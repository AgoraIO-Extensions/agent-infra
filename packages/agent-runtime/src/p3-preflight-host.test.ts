import { generateKeyPairSync } from "node:crypto";
import {
	type P3PreflightHandoffV1,
	P3PreflightHandoffV1Schema,
} from "@agent-infra/contracts/runtime/p3-preflight-v1";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { p3EgressFixture, p3Submit } from "./p3-model-egress.test-support.js";
import {
	P3PreflightHostV1,
	P3PreflightRejectedV1,
	parseP3PreflightStartupV1,
} from "./p3-preflight-host.js";

let fixture: Awaited<ReturnType<typeof p3EgressFixture>>;
beforeAll(async () => {
	fixture = await p3EgressFixture();
}, 60_000);
afterAll(async () => fixture?.close());
beforeEach(() => fixture.reset());

const startup = {
	runId: "123",
	runAttempt: 1,
	templateId: "codex" as const,
	measureId: "measure-1",
};
const claims = {
	grantId: "grant-1",
	authorizationRecordId: "authorization-1",
	requestDigest: "2".repeat(64),
	executionId: "execution-1",
};
const action = {
	kind: "model" as const,
	nativeSessionRef: "native-1",
	executionId: "execution-1",
	runtimeOperationId: "execution-1",
	operationRef: "operation-1",
	attemptRef: "attempt-1",
};

function host(withOrdering = true) {
	return new P3PreflightHostV1({
		startup,
		publicKey: fixture.batch.publicKey,
		trustRoots: fixture.trustRoots,
		...(withOrdering ? { ordering: fixture.ordering } : {}),
		resolvers: () => [fixture.resolver],
	});
}

function signed(
	target: P3PreflightHostV1,
	patch: (
		value: Omit<P3PreflightHandoffV1, "signature" | "submit">,
	) => void = () => {},
) {
	return fixture.handoff(
		p3Submit(),
		(value) => {
			value.binding.template.reasoningLevel = "medium";
			patch(value);
		},
		target.hostNonce,
	);
}

describe("dedicated startup", () => {
	it("parses exactly the four protected arguments", () => {
		expect(parseP3PreflightStartupV1([])).toBeUndefined();
		expect(
			parseP3PreflightStartupV1(["--p3-preflight-v1", "123", "1", "pi", "m-1"]),
		).toEqual({
			runId: "123",
			runAttempt: 1,
			templateId: "pi",
			measureId: "m-1",
		});
		for (const argv of [
			["--p3-preflight-v1", "123", "1", "pi"],
			["--p3-preflight-v1", "123", "1", "other", "m-1"],
			["--p3-preflight-v1", "0", "1", "pi", "m-1"],
			["--p3-preflight-v1", "123", "1", "pi", "m-1", "extra"],
		])
			expect(() => parseP3PreflightStartupV1(argv)).toThrow(
				"RUNTIME_CONFIGURATION_INVALID",
			);
	});
});

describe("handoff admission", () => {
	it("accepts one signed handoff bound to this instance and its submit", () => {
		const target = host();
		const handoff = signed(target);
		expect(P3PreflightHandoffV1Schema.safeParse(handoff).success).toBe(true);
		const sha = target.admit(handoff, claims);
		expect(sha).toBe(fixture.handoffSha256(handoff));
		// Never a second handoff, even an identical one.
		expect(() => target.admit(handoff, claims)).toThrow(P3PreflightRejectedV1);
	});

	it.each([
		[
			"another instance nonce",
			(v: Omit<P3PreflightHandoffV1, "signature" | "submit">) => {
				v.binding.hostNonce = "other";
			},
		],
		[
			"another run",
			(v: Omit<P3PreflightHandoffV1, "signature" | "submit">) => {
				v.binding.runId = "124";
			},
		],
		[
			"another attempt",
			(v: Omit<P3PreflightHandoffV1, "signature" | "submit">) => {
				v.binding.runAttempt = 2;
			},
		],
		[
			"another measurement",
			(v: Omit<P3PreflightHandoffV1, "signature" | "submit">) => {
				v.binding.measureId = "measure-2";
			},
		],
		[
			"another template",
			(v: Omit<P3PreflightHandoffV1, "signature" | "submit">) => {
				v.binding.template.templateId = "pi";
				v.baseline.templateId = "pi";
				v.observed.templateId = "pi";
			},
		],
		[
			"another grant",
			(v: Omit<P3PreflightHandoffV1, "signature" | "submit">) => {
				v.binding.grantId = "grant-2";
			},
		],
		[
			"another selection",
			(v: Omit<P3PreflightHandoffV1, "signature" | "submit">) => {
				v.binding.template.modelOptionId = "option-2";
			},
		],
		[
			"a crossed deadline",
			(v: Omit<P3PreflightHandoffV1, "signature" | "submit">) => {
				v.binding.deadline = Date.now() - 1;
			},
		],
		[
			"an observation that differs from the baseline",
			(v: Omit<P3PreflightHandoffV1, "signature" | "submit">) => {
				v.observed.answers = v.observed.answers.slice(0, 1);
			},
		],
	])("rejects %s", (_name, patch) => {
		const target = host();
		expect(() => target.admit(signed(target, patch), claims)).toThrow(
			P3PreflightRejectedV1,
		);
	});

	it("rejects a handoff signed by another key, or with duplicate JSON keys", () => {
		const target = host();
		const handoff = signed(target);
		const other = new P3PreflightHostV1({
			startup,
			publicKey: generateKeyPairSync("ed25519").publicKey,
			trustRoots: fixture.trustRoots,
		});
		expect(() =>
			other.admit(
				{
					...handoff,
					binding: { ...handoff.binding, hostNonce: other.hostNonce },
				},
				claims,
			),
		).toThrow(P3PreflightRejectedV1);
		const text = JSON.stringify(handoff);
		expect(target.parse(text)).toEqual(handoff);
		expect(() =>
			target.parse(text.replace('{"v":1,', '{"v":1,"v":1,')),
		).toThrow(P3PreflightRejectedV1);
		expect(() =>
			target.parse(JSON.stringify({ ...handoff, extra: true })),
		).toThrow(P3PreflightRejectedV1);
	});

	it("releases no sender for another execution or before admission", () => {
		const target = host();
		expect(() => target.egressFor(action, () => {})).toThrow(
			P3PreflightRejectedV1,
		);
		target.admit(signed(target), claims);
		expect(() =>
			target.egressFor({ ...action, executionId: "execution-2" }, () => {}),
		).toThrow(P3PreflightRejectedV1);
	});
});

/** Runner stand-in: pulls through the Host entry and relays to the writer. */
async function runner(
	target: P3PreflightHostV1,
	sha: string,
	signal: AbortSignal,
) {
	for (;;) {
		const request = await target.next(sha, signal);
		if (!request) return;
		target.result(JSON.stringify(await fixture.writer(request)));
	}
}

describe("write checks through the Host entry", () => {
	it("completes one real write with the runner relay and records it", async () => {
		const target = host();
		const sha = target.admit(signed(target), claims);
		const stop = new AbortController();
		const relay = runner(target, sha, stop.signal);
		const response = await target
			.egressFor(action, () => {})
			.send({
				url: `${fixture.origin}/v1/responses`,
				headers: { authorization: "Bearer relay-key-0123456789abcdef" },
				body: "{}",
				signal: AbortSignal.timeout(10_000),
				assertCurrent: () => {},
			});
		expect(await response.text()).toBe("hello");
		stop.abort();
		await relay;
		expect(fixture.totals()).toMatchObject({
			requests: 1,
			authorizationHeaders: 1,
		});
		const records = target.readback(sha);
		expect(records.every((entry) => entry.handoffSha256 === sha)).toBe(true);
		expect(records.find((entry) => entry.stage === "handed-off")).toMatchObject(
			{
				operationRef: "operation-1",
				attemptRef: "attempt-1",
				writeSeq: 1,
			},
		);
		expect(records.at(-1)).toMatchObject({
			stage: "terminal",
			outcome: "completed",
		});
		expect(() => target.readback("0".repeat(64))).toThrow(
			P3PreflightRejectedV1,
		);
	});

	it("refuses every write in the production shape without an ordering authority", async () => {
		const target = host(false);
		const sha = target.admit(signed(target), claims);
		const stop = new AbortController();
		const relay = runner(target, sha, stop.signal);
		const error = await target
			.egressFor(action, () => {})
			.send({
				url: `${fixture.origin}/v1/responses`,
				headers: { authorization: "Bearer relay-key-0123456789abcdef" },
				body: "{}",
				signal: AbortSignal.timeout(10_000),
				assertCurrent: () => {},
			})
			.catch((reason) => reason);
		stop.abort();
		await relay;
		expect(error).toMatchObject({
			code: "P3_EGRESS_ORDERING_UNAVAILABLE",
			written: false,
		});
		expect(fixture.totals()).toMatchObject({
			requests: 0,
			authorizationHeaders: 0,
			bodyBytes: 0,
		});
		expect(target.readback(sha).at(-1)).toMatchObject({
			stage: "rejected",
			authorizationBytes: 0,
			bodyBytes: 0,
			check: { writeSeq: 1 },
		});
	});

	it("rejects an undelivered or replayed result", async () => {
		const target = host();
		const sha = target.admit(signed(target), claims);
		let previous: string | undefined;
		const stop = new AbortController();
		const relay = (async () => {
			const request = await target.next(sha, stop.signal);
			if (!request) return;
			previous = JSON.stringify(await fixture.writer(request));
			target.result(previous);
		})();
		await (
			await target
				.egressFor(action, () => {})
				.send({
					url: `${fixture.origin}/v1/responses`,
					headers: {},
					body: "{}",
					signal: AbortSignal.timeout(10_000),
					assertCurrent: () => {},
				})
		).text();
		await relay;
		expect(() => target.result(previous!)).toThrow(P3PreflightRejectedV1);
		expect(() => target.result("{}")).toThrow(P3PreflightRejectedV1);
	});
});

describe("records across a Host restart", () => {
	it("cannot read back the original attempt from a new instance", async () => {
		const original = host();
		const sha = original.admit(signed(original), claims);
		const stop = new AbortController();
		const relay = runner(original, sha, stop.signal);
		await (
			await original
				.egressFor(action, () => {})
				.send({
					url: `${fixture.origin}/v1/responses`,
					headers: {},
					body: "{}",
					signal: AbortSignal.timeout(10_000),
					assertCurrent: () => {},
				})
		).text();
		stop.abort();
		await relay;
		// Same instance before cleanup: the full record is available.
		expect(original.readback(sha).at(-1)).toMatchObject({ stage: "terminal" });
		// A restarted Host has no journal for it; the attempt is unknown.
		expect(() => host().readback(sha)).toThrow(P3PreflightRejectedV1);
	});
});

describe("assembled Driver and transport", () => {
	it("refuses a handoff for another assembly of the same template", () => {
		const make = (transport: "paseo-sdk-pod" | null) =>
			new P3PreflightHostV1({
				startup,
				assembly: { driver: "codex", transport },
				publicKey: fixture.batch.publicKey,
				trustRoots: fixture.trustRoots,
			});
		// The fixture's handoff names the native Codex assembly (transport null).
		const native = make(null);
		expect(native.admit(signed(native), claims)).toMatch(/^[a-f0-9]{64}$/);
		const sdk = make("paseo-sdk-pod");
		expect(() => sdk.admit(signed(sdk), claims)).toThrow(P3PreflightRejectedV1);
	});
});
