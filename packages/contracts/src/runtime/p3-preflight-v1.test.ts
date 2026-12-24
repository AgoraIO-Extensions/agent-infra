import { generateKeyPairSync, sign } from "node:crypto";
import { expect, it } from "vitest";
import {
	P3PreflightAnswerV1Schema,
	P3PreflightCheckRequestV1Schema,
	P3PreflightCheckResultV1Schema,
	P3PreflightRecordV1Schema,
	P3PreflightScopeV1Schema,
	p3PreflightCanonicalV1,
	p3PreflightCheckSha256V1,
	p3PreflightResultSigningBytesV1,
	p3PreflightTrustSha256V1,
	parseP3PreflightJsonV1,
	verifyP3PreflightCheckResultV1,
} from "./p3-preflight-v1.ts";

const request = {
	v: 1,
	purpose: "p3-5810-check",
	handoffSha256: "a".repeat(64),
	operationRef: "operation-1",
	attemptRef: "attempt-1",
	socketRef: "socket-1",
	writeSeq: 1,
	nonce: "nonce-1",
	deadline: 1_000,
} as const;

it("encodes canonical bytes in the table order, whatever the input order", () => {
	const reversed = Object.fromEntries(Object.entries(request).reverse());
	expect(
		p3PreflightCanonicalV1(
			P3PreflightCheckRequestV1Schema,
			reversed,
		).toString(),
	).toBe(JSON.stringify(request));
	expect(p3PreflightCheckSha256V1(reversed as never)).toBe(
		p3PreflightCheckSha256V1(request),
	);
});

it("rejects duplicate keys, extra fields and non-integer TTLs", () => {
	expect(() => parseP3PreflightJsonV1('{"v":1,"v":2}')).toThrow(
		"P3_PREFLIGHT_JSON_DUPLICATE_KEY",
	);
	expect(() => parseP3PreflightJsonV1('{"a":{"b":1,"b":1}}')).toThrow(
		"P3_PREFLIGHT_JSON_DUPLICATE_KEY",
	);
	expect(parseP3PreflightJsonV1('{"a":"\\"b","c":[1,{"d":null}]}')).toEqual({
		a: '"b',
		c: [1, { d: null }],
	});
	expect(
		P3PreflightCheckRequestV1Schema.safeParse({ ...request, extra: 1 }).success,
	).toBe(false);
	const answer = {
		resolver: "10.0.0.10",
		name: "relay.p3.test",
		family: "A",
		kind: "address",
		value: "192.0.2.1",
		startedAt: 1,
		ttlSeconds: 0,
	};
	expect(P3PreflightAnswerV1Schema.safeParse(answer).success).toBe(true);
	for (const ttlSeconds of [-1, 1.5, "1", 2 ** 53])
		expect(
			P3PreflightAnswerV1Schema.safeParse({ ...answer, ttlSeconds }).success,
		).toBe(false);
});

it("fixes the four templates in order", () => {
	const template = (templateId: string) => ({
		templateId,
		driver: templateId,
		transport: null,
		protocol: "p",
		configurationRevision: "r",
		runtimeConfigVersion: "c",
		modelId: "m",
		modelOptionId: "o",
		reasoningLevel: "high",
	});
	const scope = (ids: string[]) => ({
		slot: "p3",
		stage: "install",
		clusterUid: "c",
		namespaceUid: "n",
		installationId: "i",
		appSha: "a".repeat(40),
		configurationVersion: "v",
		materialVersion: "m",
		templates: ids.map(template),
	});
	expect(
		P3PreflightScopeV1Schema.safeParse(
			scope(["claude", "codex", "opencode", "pi"]),
		).success,
	).toBe(true);
	expect(
		P3PreflightScopeV1Schema.safeParse(
			scope(["codex", "claude", "opencode", "pi"]),
		).success,
	).toBe(false);
});

it("verifies a result only with its own key and purpose", () => {
	const key = generateKeyPairSync("ed25519");
	const unsigned = {
		v: 1 as const,
		purpose: "p3-5810-result" as const,
		checkSha256: p3PreflightCheckSha256V1(request),
		headSha: "b".repeat(40),
		checkedAt: 1,
		expiresAt: 2,
		decision: "allow" as const,
	};
	const signature = sign(
		null,
		p3PreflightResultSigningBytesV1({ ...unsigned, signature: "x".repeat(86) }),
		key.privateKey,
	).toString("base64url");
	const result = P3PreflightCheckResultV1Schema.parse({
		...unsigned,
		signature,
	});
	expect(verifyP3PreflightCheckResultV1(result, key.publicKey)).toBe(true);
	expect(
		verifyP3PreflightCheckResultV1(
			{ ...result, decision: "deny" },
			key.publicKey,
		),
	).toBe(false);
	expect(
		verifyP3PreflightCheckResultV1(
			result,
			generateKeyPairSync("ed25519").publicKey,
		),
	).toBe(false);
});

it("digests the de-duplicated, sorted trust roots", () => {
	expect(p3PreflightTrustSha256V1(["b", "a", "b"])).toBe(
		p3PreflightTrustSha256V1(["a", "b"]),
	);
});

it("defines the operation record and refuses an expected length as receipt", () => {
	const base = {
		v: 1,
		handoffSha256: "a".repeat(64),
		operationRef: "operation-1",
		attemptRef: "attempt-1",
		seq: 1,
		at: 1,
	};
	const write = { socketRef: "s", writeSeq: 1, checkSha256: "b".repeat(64) };
	expect(
		P3PreflightRecordV1Schema.safeParse({
			...base,
			stage: "flushed",
			...write,
			acceptedBytes: 10,
		}).success,
	).toBe(true);
	expect(
		P3PreflightRecordV1Schema.safeParse({
			...base,
			stage: "rejected",
			code: "c",
			check: write,
			authorizationBytes: 1,
			bodyBytes: 0,
		}).success,
	).toBe(false);
	expect(
		P3PreflightRecordV1Schema.safeParse({
			...base,
			stage: "terminal",
			outcome: "unknown",
			code: null,
			status: null,
		}).success,
	).toBe(true);
	expect(
		P3PreflightRecordV1Schema.safeParse({ ...base, stage: "written" }).success,
	).toBe(false);
});
