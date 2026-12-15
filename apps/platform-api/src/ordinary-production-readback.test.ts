import { createHash, randomUUID } from "node:crypto";
import { generateKeyPair, SignJWT } from "jose";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	createOrdinaryProductionReadbackApp,
	ordinaryProductionReadbackContentType,
	ordinaryProductionReadbackPath,
} from "./ordinary-production-readback.js";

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
	const target = { ...installation, apiPodUid, workerReplicas: 1 };
	const worker = { uid: randomUUID(), capacitySha256: "a".repeat(64) };
	const readWorkers = vi.fn(async (_namespaceUid: string, revision: number) => {
		if (revision !== 123)
			throw new Error(`ORDINARY_WORKER_CAPACITY_UNAVAILABLE: ${sentinel}`);
		return [worker];
	});
	const verifyNativeBinding = vi.fn(async () => true as const);
	const readPlatform = vi.fn(async () => ({
		migrationTime: 100,
		activeExecutions: 3,
	}));
	const readDirectory = vi.fn(async () => 200 as number | null);
	const makeApp = () =>
		createOrdinaryProductionReadbackApp(() => target, {
			readPlatform,
			readDirectory,
			readWorkers,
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
		signer = privateKey,
	) => {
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
			.setAudience(`agent-infra:ordinary-production-readback:v1:${digest}`)
			.setJti(randomUUID())
			.setIssuedAt()
			.setNotBefore("0s")
			.setExpirationTime("2m")
			.sign(signer);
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
		await encode(request, { synthetic: sentinel }, otherSigner),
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
});
