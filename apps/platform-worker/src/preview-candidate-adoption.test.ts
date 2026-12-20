import { PreviewCandidateDecisionResponseV1Schema } from "@agent-infra/contracts/runtime";
import { expect, it } from "vitest";
import {
	previewCandidateAdoptionFixtureV1 as fixture,
	now,
	other,
	uid,
} from "./preview-candidate-adoption.fixture.js";
import { createPreviewCandidateDecisionApp } from "./preview-candidate-adoption.js";

it("correlates API acquisition and its terminal confirmation to the same Worker process", async () => {
	const f = await fixture();
	const credential = "c".repeat(64);
	const app = createPreviewCandidateDecisionApp(f.adoption, credential);
	const replacement = createPreviewCandidateDecisionApp(
		f.replacement,
		credential,
	);
	const context = {
		process: uid,
		instance: other,
		decision: uid,
		issuedAt: now,
		operation: "turn.submit",
	};
	const call = (
		action: "acquire" | "release",
		token?: string,
		use = app,
		authorization = credential,
	) =>
		use.fetch(
			new Request(
				"http://worker/internal/worker/v1/preview-candidate-decision",
				{
					method: "POST",
					body: JSON.stringify({
						action,
						...context,
						...(token ? { token } : {}),
					}),
					headers: { authorization: "Bearer " + authorization },
				},
			),
		);
	expect((await call("acquire", undefined, app, "wrong")).status).toBe(403);
	expect(f.decisions).toHaveLength(0);
	const acquired = await call("acquire");
	expect(acquired.status).toBe(200);
	const { token, receipt } = PreviewCandidateDecisionResponseV1Schema.parse(
		await acquired.json(),
	);
	expect(receipt).toEqual(f.receipt);
	expect((await call("acquire")).status).toBe(503);
	expect((await call("acquire", undefined, replacement)).status).toBe(503);
	f.close();
	expect((await call("release", token, replacement)).status).toBe(503);
	expect(f.decisions).toHaveLength(1);
	expect((await call("release", uid)).status).toBe(503);
	f.assumptions.lostReplace = true;
	expect((await call("release", token)).status).toBe(204);
	expect((await call("release", token)).status).toBe(204);
	expect(f.decisions).toHaveLength(0);
	expect((await call("acquire")).status).toBe(503);
});

it.each([
	"roleMismatch",
	"markerMoved",
	"stale",
	"notReady",
	"expireAtLastRead",
] as const)(
	"denies and settles preflight when %s is observed",
	async (drift) => {
		const f = await fixture();
		f.assumptions[drift] = true;
		const owner = f.adoption.localOwner("execution.renew");
		await expect(f.adoption.acquire(owner)).rejects.toThrow();
		expect(f.decisions).toHaveLength(0);
	},
);

it.each([0, 3])(
	"reads back the original CAS after %s earlier conflicts and a lost response",
	async (conflictsBeforeWrite) => {
		const f = await fixture();
		const owner = f.adoption.localOwner("execution.renew");
		f.assumptions.conflictsBeforeWrite = conflictsBeforeWrite;
		f.assumptions.lostReplace = true;
		await expect(f.adoption.acquire(owner)).resolves.toMatchObject({
			receipt: f.receipt,
		});
		await expect(f.replacement.acquire(owner)).rejects.toThrow();
		expect(f.decisions).toHaveLength(1);
		await f.adoption.release(owner);
		expect(f.decisions).toHaveLength(0);
	},
);

it("blocks the deployment writer until the actual original Worker decision is terminal", async () => {
	const f = await fixture();
	const owner = f.adoption.localOwner("execution.renew");
	await f.adoption.acquire(owner);
	expect(() => f.retire()).toThrow("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
	await expect(f.replacement.release(owner)).rejects.toThrow();
	await expect(
		f.adoption.acquire(f.adoption.localOwner("turn.submit")),
	).rejects.toThrow();
	expect(f.decisions).toHaveLength(1);
	await f.adoption.release(owner);
	expect(() => f.retire()).not.toThrow();
	expect(f.decisions).toHaveLength(0);
});

it.each(["object", "receipt"] as const)(
	"keeps an original Worker decision when the coordinator %s changes",
	async (change) => {
		const f = await fixture({ stdioProvider: "pi" });
		const owner = f.adoption.localOwner("native-capability.invoke");
		await f.adoption.acquire(owner);
		expect(() => f.retire()).toThrow("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
		f.replaceCoordinatorIdentity(change);
		await expect(f.adoption.release(owner)).rejects.toThrow();
		expect(f.decisions).toHaveLength(1);
		expect(() => f.retire()).toThrow("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
	},
);
