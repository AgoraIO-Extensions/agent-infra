import { createHash, randomUUID } from "node:crypto";
import { generateKeyPair, SignJWT } from "jose";
import { expect, it, vi } from "vitest";
import {
	createOrdinaryProductionReadbackApp,
	ordinaryProductionReadbackPath,
} from "./ordinary-production-readback.js";

it("uses signed protected deploy requests once for their actual installation and only returns the fixed gate facts", async () => {
	const { publicKey, privateKey } = await generateKeyPair("RS256");
	const target = {
		namespace: "agent-infra",
		release: "agent-infra",
		namespaceUid: randomUUID(),
		apiPodUid: randomUUID(),
		revision: 123,
		sourceSha: "a".repeat(40),
	};
	const readPlatform = vi.fn(async () => ({
		migrationTime: 100,
		activeExecutions: 3,
	}));
	const readDirectory = vi.fn(async () => 200 as number | null);
	const makeApp = () => createOrdinaryProductionReadbackApp(() => target, {
		readPlatform,
		readDirectory,
		keys: async () => publicKey,
	});
	const { app } = makeApp();
	const { apiPodUid, ...installation } = target;
	const request = {
		schemaVersion: 1,
		purpose: "gate",
		phase: "plan",
		dispatchSha: "b".repeat(40),
		run: "9201",
		attempt: "1",
		target: installation,
		candidate: { sourceSha: "c".repeat(40), renderSha256: "d".repeat(64) },
	};
	const encode = async (input: unknown, overrides = {}) => {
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
			.sign(privateKey);
		return {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
			},
			body,
		};
	};
	for (const invalid of [
		await encode({ ...request, purpose: "other" }),
		await encode({ ...request, target: { ...installation, revision: 122 } }),
		await encode({
			...request,
			target: { ...installation, namespaceUid: randomUUID() },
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
	const issueChallenge = async () => {
		const received = await app.request(ordinaryProductionReadbackPath, await encode(request));
		expect(received.status).toBe(200);
		const { challenge } = await received.json() as { challenge: { apiPodUid: string; nonce: string } };
		expect(challenge).toMatchObject({ apiPodUid, nonce: expect.any(String) });
		return challenge;
	};
	const challenge = await issueChallenge();
	expect(readPlatform).not.toHaveBeenCalled();
	const admitted = await encode({ ...request, challenge });
	expect((await makeApp().app.request(ordinaryProductionReadbackPath, admitted)).status).toBe(403);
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
});
