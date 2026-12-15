import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ordinaryReadbackAudienceV1 } from "@agent-infra/contracts/pilot";
import {
	type WorkerNetworkMountV1,
	workerNetworkMountSetSha256V1,
} from "@agent-infra/platform-core";
import { getRequestListener } from "@hono/node-server";
import { generateKeyPair, SignJWT } from "jose";
import { expect, it, vi } from "vitest";
import { readOrdinaryProductionTls } from "../../../deploy/ack/ordinary-production-readback-tls.ts";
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

it("uses signed protected deploy requests once for their actual installation and only returns the fixed gate facts", async () => {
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
			throw new Error("ORDINARY_WORKER_CAPACITY_UNAVAILABLE");
		return [worker];
	});
	const verifyNativeBinding = vi.fn(async () => true);
	const readPlatform = vi.fn(async () => ({
		migrationTime: 100,
		activeExecutions: 3,
	}));
	const readDirectory = vi.fn(async () => 200 as number | null);
	const mount: WorkerNetworkMountV1 = {
		sourceSha: installation.sourceSha,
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
	const encode = async (input: unknown, overrides = {}, purpose?: string) => {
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
			workflow_sha: request.dispatchSha,
			sha: request.dispatchSha,
			run_id: request.run,
			run_attempt: request.attempt,
			check_run_id: "84001",
			...overrides,
		})
			.setProtectedHeader({ alg: "RS256" })
			.setIssuer("https://token.actions.githubusercontent.com")
			.setSubject(
				"repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:production",
			)
			.setAudience(
				ordinaryReadbackAudienceV1(
					purpose ?? (input as { purpose: string }).purpose,
					digest,
				),
			)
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
	};
	for (const invalid of [
		await encode({ ...request, purpose: "other" }),
		await encode({
			...request,
			target: { ...request.target, namespaceUid: randomUUID() },
		}),
		await encode({ ...request, directoryQuery: "invalid" }),
		await encode(request, { ref: "refs/pull/5536/merge" }),
		await encode(request, { run_attempt: "2" }),
	]) {
		expect(
			(await app.request(ordinaryProductionReadbackPath, invalid)).status,
		).toBe(403);
	}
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
	expect(
		(await app.request(ordinaryProductionReadbackPath, admitted)).status,
	).toBe(403);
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
