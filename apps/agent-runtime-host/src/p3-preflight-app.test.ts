import { P3PreflightHostV1 } from "@agent-infra/agent-runtime";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
	p3EgressFixture,
	p3Submit,
} from "../../../packages/agent-runtime/src/p3-model-egress.test-support.js";
import { createRuntimeHostApp, p3PreflightPathsV1 } from "./app.js";

let fixture: Awaited<ReturnType<typeof p3EgressFixture>>;
beforeAll(async () => {
	fixture = await p3EgressFixture();
}, 60_000);
afterAll(async () => fixture?.close());

const token = "synthetic-service-proof";
const claims = {
	workerId: "ack-template-validator",
	grantId: "grant-1",
	authorizationRecordId: "authorization-1",
	requestDigest: "2".repeat(64),
	executionId: "execution-1",
};

function setup() {
	const preflight = new P3PreflightHostV1({
		startup: {
			runId: "123",
			runAttempt: 1,
			templateId: "codex",
			measureId: "measure-1",
		},
		publicKey: fixture.batch.publicKey,
		trustRoots: fixture.trustRoots,
	});
	const submitTurnV4 = vi.fn(async () => ({ schemaVersion: 4 }));
	const app = createRuntimeHostApp({
		host: { submitTurnV4 } as never,
		serviceToken: token,
		verifyGrant: () => {
			throw new Error("unused");
		},
		runtimeWorkerId: claims.workerId,
		verifyGrantV4: async (request: unknown) => ({ request, claims }) as never,
		validationPurpose: "template-model",
		p3PreflightV1: preflight,
	});
	const post = (path: string, body: unknown) =>
		app.request(path, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
			},
			body: typeof body === "string" ? body : JSON.stringify(body),
		});
	return { preflight, submitTurnV4, post };
}

it("closes the bare V4 submit and exposes only the preflight entry", async () => {
	const { post, preflight, submitTurnV4 } = setup();
	expect((await post("/internal/runtime/v4/turns", {})).status).toBe(403);
	expect((await post("/internal/runtime/v4/instructions", {})).status).toBe(
		403,
	);
	const nonce = await post(p3PreflightPathsV1.nonce, {});
	expect(await nonce.json()).toEqual({ v: 1, hostNonce: preflight.hostNonce });
	expect(submitTurnV4).not.toHaveBeenCalled();
});

it("submits the original V4 transport once, only after the handoff binds", async () => {
	const { post, preflight, submitTurnV4 } = setup();
	const wrongNonce = fixture.handoff(p3Submit(), () => {}, "other-nonce");
	expect((await post(p3PreflightPathsV1.turns, wrongNonce)).status).toBe(403);
	expect(submitTurnV4).not.toHaveBeenCalled();
	const handoff = fixture.handoff(p3Submit(), () => {}, preflight.hostNonce);
	const accepted = await post(p3PreflightPathsV1.turns, handoff);
	expect(accepted.status).toBe(200);
	expect(submitTurnV4).toHaveBeenCalledExactlyOnceWith(handoff.submit);
	expect((await post(p3PreflightPathsV1.turns, handoff)).status).toBe(403);
	expect(submitTurnV4).toHaveBeenCalledTimes(1);
	const records = await post(p3PreflightPathsV1.records, {
		v: 1,
		handoffSha256: fixture.handoffSha256(handoff),
	});
	expect(await records.json()).toEqual({ v: 1, records: [] });
});

it("rejects a duplicated key before verifying the Grant", async () => {
	const { post, preflight, submitTurnV4 } = setup();
	const handoff = fixture.handoff(p3Submit(), () => {}, preflight.hostNonce);
	const text = JSON.stringify(handoff).replace('{"v":1,', '{"v":1,"v":1,');
	expect((await post(p3PreflightPathsV1.turns, text)).status).toBe(403);
	expect(submitTurnV4).not.toHaveBeenCalled();
});

it("parses every preflight body strictly", async () => {
	const { post, preflight } = setup();
	expect((await post(p3PreflightPathsV1.nonce, {})).status).toBe(200);
	expect((await post(p3PreflightPathsV1.nonce, { v: 1 })).status).toBe(403);
	expect((await post(p3PreflightPathsV1.nonce, "")).status).toBe(403);
	const handoff = fixture.handoff(p3Submit(), () => {}, preflight.hostNonce);
	await post(p3PreflightPathsV1.turns, handoff);
	const sha = fixture.handoffSha256(handoff);
	for (const path of [
		p3PreflightPathsV1.records,
		p3PreflightPathsV1.checksNext,
	]) {
		const duplicate = `{"v":1,"handoffSha256":"${"0".repeat(64)}","handoffSha256":"${sha}"}`;
		expect((await post(path, duplicate)).status).toBe(403);
		expect(
			(await post(path, { v: 1, handoffSha256: sha, extra: true })).status,
		).toBe(403);
	}
	expect(
		(await post(p3PreflightPathsV1.records, { v: 1, handoffSha256: sha }))
			.status,
	).toBe(200);
});
