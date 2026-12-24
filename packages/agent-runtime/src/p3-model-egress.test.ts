import {
	type P3PreflightAnswerV1,
	P3PreflightRecordV1Schema,
} from "@agent-infra/contracts/runtime/p3-preflight-v1";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	compareP3AnswersV1,
	createP3ModelEgressV1,
	P3EgressError,
	type P3EgressRecordV1,
	type P3ModelEgressOptionsV1,
	p3AnswerDeadlineV1,
} from "./p3-model-egress.js";
import { p3EgressFixture } from "./p3-model-egress.test-support.js";

let fixture: Awaited<ReturnType<typeof p3EgressFixture>>;
beforeAll(async () => {
	fixture = await p3EgressFixture();
}, 60_000);
afterAll(async () => fixture?.close());
beforeEach(() => fixture.reset());

const submit = { businessRequest: { executionId: "execution-1" } } as never;

function egress(
	patch: Partial<P3ModelEgressOptionsV1> = {},
	handoff = fixture.handoff(submit),
) {
	const records: P3EgressRecordV1[] = [];
	const value = createP3ModelEgressV1({
		handoff,
		handoffSha256: fixture.handoffSha256(handoff),
		operationRef: "operation-1",
		attemptRef: "attempt-1",
		trustRoots: fixture.trustRoots,
		publicKey: fixture.batch.publicKey,
		check: (request) => fixture.writer(request),
		assertHostCurrent: () => {},
		ordering: fixture.ordering,
		// Every record must satisfy the shared contract exactly.
		record: (entry) => records.push(P3PreflightRecordV1Schema.parse(entry)),
		resolvers: () => [fixture.resolver],
		...patch,
	});
	return { value, records };
}

const credential = "relay-key-0123456789abcdef";
const send = (
	target: ReturnType<typeof egress>["value"],
	patch: { assertCurrent?: () => void; signal?: AbortSignal } = {},
) =>
	target.send({
		url: `${fixture.origin}/v1/responses`,
		headers: {
			authorization: `Bearer ${credential}`,
			"content-type": "application/json",
		},
		body: '{"model":"m"}',
		signal: patch.signal ?? AbortSignal.timeout(10_000),
		assertCurrent: patch.assertCurrent ?? (() => {}),
	});

async function refused(
	promise: Promise<unknown>,
	code: string,
	records?: P3EgressRecordV1[],
) {
	const error = await promise.then(
		() => undefined,
		(reason: unknown) => reason,
	);
	expect(error).toBeInstanceOf(P3EgressError);
	expect((error as P3EgressError).code).toBe(code);
	expect((error as P3EgressError).written).toBe(false);
	// No authentication header or body reached any controlled endpoint.
	const totals = fixture.totals();
	expect(totals.requests).toBe(0);
	expect(totals.authorizationHeaders).toBe(0);
	expect(totals.bodyBytes).toBe(0);
	for (const observation of fixture.observations.values())
		expect(observation.rawBytes).toBe(0);
	if (records) {
		// Exactly one completion record, the refusal; nothing was handed off.
		expect(records.at(-1)).toMatchObject({
			stage: "rejected",
			code,
			authorizationBytes: 0,
			bodyBytes: 0,
		});
		expect(
			records.filter((entry) =>
				["handed-off", "flushed", "terminal", "rejected"].includes(entry.stage),
			),
		).toHaveLength(1);
		expect(records.map((entry) => entry.seq)).toEqual(
			records.map((_entry, index) => index + 1),
		);
	}
}

const stages = (records: P3EgressRecordV1[]) =>
	records.map((entry) => entry.stage);

describe("p3 model egress success", () => {
	it("writes once on the verified socket of the first current address", async () => {
		const { value, records } = egress();
		const response = await send(value);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("hello");
		expect(fixture.observations.get("127.0.0.1")).toMatchObject({
			requests: 1,
			authorizationHeaders: 1,
			bodyBytes: 13,
			paths: ["/v1/responses"],
		});
		// The second address was handshaken and checked, never written.
		expect(fixture.observations.get("::1")).toMatchObject({
			requests: 0,
			authorizationHeaders: 0,
			bodyBytes: 0,
		});
		expect(fixture.authority.commits).toBe(1);
		expect(stages(records).slice(0, 3)).toEqual(["dns", "check", "handed-off"]);
		expect(new Set(stages(records))).toEqual(
			new Set(["dns", "check", "handed-off", "flushed", "terminal"]),
		);
		const handedOff = records.find((entry) => entry.stage === "handed-off");
		const flushed = records.find((entry) => entry.stage === "flushed");
		expect(handedOff).toMatchObject({
			writeSeq: 1,
			bodyBytes: 13,
			authorizationBytes: Buffer.byteLength(
				`authorization: Bearer ${credential}`,
			),
		});
		// Acceptance is the confirmed flush, the same socket and check.
		expect(flushed).toMatchObject({
			socketRef: (handedOff as { socketRef: string }).socketRef,
			checkSha256: (handedOff as { checkSha256: string }).checkSha256,
			acceptedBytes: (handedOff as { bytes: number }).bytes,
		});
		expect(records.at(-1)).toMatchObject({
			stage: "terminal",
			outcome: "completed",
			status: 200,
		});
		expect(JSON.stringify(records)).not.toContain(credential);
	});

	it("accepts a reordered address set and follows the current order", async () => {
		fixture.dns.A = { addresses: [] };
		fixture.dns.AAAA = { addresses: [{ ip: "::1", ttl: 300 }] };
		const handoff = fixture.handoff(submit, (value) => {
			value.baseline.answers = [
				{ ...value.baseline.answers[0]!, kind: "NODATA", value: "x" },
				value.baseline.answers[1]!,
			];
			value.baseline.peers = value.baseline.peers.filter(
				(peer) => peer.address === "::1",
			);
		});
		const response = await send(egress({}, handoff).value);
		expect(await response.text()).toBe("hello");
		expect(fixture.observations.get("::1")?.requests).toBe(1);

		fixture.reset();
		const reversed = fixture.handoff(submit, (value) => {
			value.baseline.answers.reverse();
			value.baseline.peers.reverse();
		});
		await (await send(egress({}, reversed).value)).text();
		expect(fixture.observations.get("127.0.0.1")?.requests).toBe(1);
	});

	it("decodes content-length and close-delimited bodies", async () => {
		fixture.setResponder((_path, socket) =>
			socket.end("HTTP/1.1 200 OK\r\ncontent-length: 3\r\n\r\nabc"),
		);
		expect(await (await send(egress().value)).text()).toBe("abc");
		fixture.setResponder((_path, socket) =>
			socket.end("HTTP/1.1 401 Unauthorized\r\n\r\nno"),
		);
		const response = await send(egress().value);
		expect(response.status).toBe(401);
		expect(await response.text()).toBe("no");
	});
});

describe("p3 model egress refuses before any business byte", () => {
	it("on resolver drift", async () => {
		const { value, records } = egress({ resolvers: () => ["10.0.0.10"] });
		await refused(send(value), "P3_EGRESS_RESOLVER_DRIFT", records);
		expect(fixture.totals().connections).toBe(0);
	});

	it("when the two-address set shrinks to one and the kept address still answers", async () => {
		fixture.dns.AAAA = { addresses: [], soaTtl: 60 };
		const { value, records } = egress();
		await refused(send(value), "P3_EGRESS_DNS_DRIFT", records);
		expect(fixture.totals().connections).toBe(0);
	});

	it("when the set grows or changes family", async () => {
		fixture.dns.AAAA = {
			addresses: [
				{ ip: "::1", ttl: 300 },
				{ ip: "::2", ttl: 300 },
			],
		};
		await refused(send(egress().value), "P3_EGRESS_DNS_DRIFT");
		fixture.reset();
		fixture.dns.A = { addresses: [], soaTtl: 60 };
		fixture.dns.AAAA = {
			addresses: [
				{ ip: "::1", ttl: 300 },
				{ ip: "::ffff:7f00:1", ttl: 300 },
			],
		};
		await refused(send(egress().value), "P3_EGRESS_DNS_DRIFT");
	});

	it("when an alias appears even though the address is unchanged", async () => {
		fixture.dns.A = {
			cname: { target: "edge.p3.test", ttl: 300 },
			addresses: [{ ip: "127.0.0.1", ttl: 300 }],
		};
		await refused(send(egress().value), "P3_EGRESS_DNS_DRIFT");
	});

	it("on any zero TTL, mixed with positive ones, before TLS", async () => {
		fixture.dns.A = {
			addresses: [
				{ ip: "127.0.0.1", ttl: 300 },
				{ ip: "127.0.0.1", ttl: 0 },
			],
		};
		await refused(send(egress().value), "P3_EGRESS_DNS_ZERO_TTL");
		expect(fixture.totals().connections).toBe(0);
		fixture.reset();
		fixture.dns.AAAA = { addresses: [], soaTtl: 0 };
		await refused(send(egress().value), "P3_EGRESS_DNS_ZERO_TTL");
		expect(fixture.totals().connections).toBe(0);
	});

	it("on truncation, NXDOMAIN, silence or an empty family without SOA", async () => {
		for (const plan of [
			{ truncated: true as const, addresses: [{ ip: "127.0.0.1", ttl: 300 }] },
			{ rcode: 3, addresses: [] },
			{ addresses: [], omitSoa: true as const },
		]) {
			fixture.reset();
			fixture.dns.A = plan;
			await refused(send(egress().value), "P3_EGRESS_DNS_UNAVAILABLE");
		}
	});

	it("exactly at the earliest DNS deadline", async () => {
		fixture.dns.A = { addresses: [{ ip: "127.0.0.1", ttl: 1 }] };
		const base = Date.now();
		let offset = 0;
		// Deterministic barrier: the clock is exactly startedAt + 1000 once the
		// resolver has the query, before the answer is parsed.
		fixture.setOnDnsQuery(() => {
			offset = 1_000;
		});
		const { value } = egress({ now: () => base + offset });
		await refused(send(value), "P3_EGRESS_DEADLINE");
		expect(fixture.totals().connections).toBe(0);
	});

	it("on a changed certificate, wrong name or different trust roots", async () => {
		let handoff = fixture.handoff(submit);
		fixture.presented["127.0.0.1"] = fixture.certs.rotated;
		await refused(send(egress({}, handoff).value), "P3_EGRESS_PEER_MISMATCH");
		fixture.reset();
		handoff = fixture.handoff(submit);
		fixture.presented["::1"] = fixture.certs.wrongName;
		// The handshake itself fails hostname verification.
		await refused(send(egress({}, handoff).value), "P3_EGRESS_TLS_UNAVAILABLE");
		fixture.reset();
		await refused(
			send(egress({ trustRoots: fixture.otherTrustRoots }).value),
			"P3_EGRESS_TRUST_DRIFT",
		);
	});

	it("when the baseline names a different peer for an address", async () => {
		const handoff = fixture.handoff(submit, (value) => {
			value.baseline.peers[0]!.leafSha256 = fixture.derSha256(
				fixture.certs.rotated.cert,
			);
		});
		await refused(send(egress({}, handoff).value), "P3_EGRESS_PEER_MISMATCH");
	});

	it("on a denied, forged, replayed or late write check", async () => {
		fixture.setWriterDecision("deny");
		await refused(send(egress().value), "P3_EGRESS_CHECK_DENIED");
		fixture.reset();
		const other = (await import("node:crypto")).generateKeyPairSync("ed25519");
		await refused(
			send(egress({ publicKey: other.publicKey }).value),
			"P3_EGRESS_CHECK_DENIED",
		);
		fixture.reset();
		let previous: unknown;
		await send(
			egress({
				check: async (request) => {
					previous = await fixture.writer(request);
					return previous;
				},
			}).value,
		).then((response) => response.text());
		fixture.reset();
		await refused(
			send(egress({ check: async () => previous }).value),
			"P3_EGRESS_CHECK_DENIED",
		);
		let skew = 0;
		await refused(
			send(
				egress({
					monotonic: () => performance.now() + skew,
					now: () => Date.now() + skew,
					check: async (request) => {
						const result = await fixture.writer(request);
						skew = 1_000;
						return result;
					},
				}).value,
			),
			"P3_EGRESS_CHECK_STALE",
		);
	});

	it("when a revocation is ordered after allow and before W", async () => {
		const hooks: Array<
			() => Partial<P3ModelEgressOptionsV1> & {
				assertCurrent?: () => void;
			}
		> = [
			() => {
				let revoked = false;
				return {
					check: async (request) => {
						const result = await fixture.writer(request);
						revoked = true;
						return result;
					},
					assertHostCurrent: () => {
						if (revoked) throw new Error("revoked");
					},
				};
			},
			() => ({
				check: async (request) => {
					const result = await fixture.writer(request);
					fixture.authority.revoked = true;
					return result;
				},
			}),
		];
		for (const hook of hooks) {
			fixture.reset();
			await refused(send(egress(hook()).value), "P3_EGRESS_AUTHORITY_REVOKED");
		}
		fixture.reset();
		let cancelled = false;
		await refused(
			send(
				egress({
					check: async (request) => {
						const result = await fixture.writer(request);
						cancelled = true;
						return result;
					},
				}).value,
				{
					assertCurrent: () => {
						if (cancelled) throw new Error("cancelled");
					},
				},
			),
			"P3_EGRESS_AUTHORITY_REVOKED",
		);
	});

	it("without an ordering authority, even with a valid allow", async () => {
		const { value, records } = egress({ ordering: undefined });
		await refused(send(value), "P3_EGRESS_ORDERING_UNAVAILABLE", records);
	});

	it("on timeout, deadline or an already-crossed operation deadline", async () => {
		const controller = new AbortController();
		await refused(
			send(
				egress({
					check: () => {
						controller.abort();
						return new Promise(() => {});
					},
				}).value,
				{ signal: controller.signal },
			),
			"P3_EGRESS_DEADLINE",
		);
		const expired = fixture.handoff(submit, (value) => {
			value.binding.deadline = Date.now() - 1;
		});
		await refused(send(egress({}, expired).value), "P3_EGRESS_DEADLINE");
	});

	it("on reuse of the same egress for a second request", async () => {
		const { value } = egress();
		await (await send(value)).text();
		fixture.reset();
		await refused(send(value), "P3_EGRESS_REQUEST_INVALID");
	});

	it("for another origin or header smuggling", async () => {
		const { value } = egress();
		await refused(
			value.send({
				url: "https://other.p3.test/v1/responses",
				headers: {},
				body: "",
				signal: AbortSignal.timeout(5_000),
				assertCurrent: () => {},
			}),
			"P3_EGRESS_REQUEST_INVALID",
		);
		await refused(
			egress().value.send({
				url: `${fixture.origin}/v1/responses`,
				headers: { host: "elsewhere" },
				body: "",
				signal: AbortSignal.timeout(5_000),
				assertCurrent: () => {},
			}),
			"P3_EGRESS_REQUEST_INVALID",
		);
	});
});

describe("request shape", () => {
	it("refuses duplicate header names that differ only in case", async () => {
		const { value, records } = egress();
		await refused(
			value.send({
				url: `${fixture.origin}/v1/responses`,
				headers: {
					authorization: `Bearer ${credential}`,
					Authorization: `Bearer ${credential}`,
				},
				body: "{}",
				signal: AbortSignal.timeout(5_000),
				assertCurrent: () => {},
			}),
			"P3_EGRESS_REQUEST_INVALID",
			records,
		);
	});

	it("still sends distinct headers on the ordinary success path", async () => {
		const { value } = egress();
		const response = await value.send({
			url: `${fixture.origin}/v1/responses`,
			headers: {
				authorization: `Bearer ${credential}`,
				"content-type": "application/json",
				"x-request-tag": "one",
			},
			body: "{}",
			signal: AbortSignal.timeout(5_000),
			assertCurrent: () => {},
		});
		expect(await response.text()).toBe("hello");
		expect(fixture.totals()).toMatchObject({
			requests: 1,
			authorizationHeaders: 1,
		});
	});

	it("classifies an authority already revoked at entry as revoked", async () => {
		const { value, records } = egress({
			assertHostCurrent: () => {
				throw new Error("revoked");
			},
		});
		await refused(send(value), "P3_EGRESS_AUTHORITY_REVOKED", records);
		expect(fixture.totals().connections).toBe(0);
	});
});

describe("dispatch revocation is the only difference", () => {
	// Same handoff, DNS, certificates and signed allow in both runs; only the
	// ordering authority's dispatch state differs at W.
	it.each([
		["not revoked", "none", 1],
		["revoked after the last check, before W", "before", 0],
		["revoked at the same instant as W", "same", 0],
		["ordering authority unreachable", "lost", 0],
	] as const)("%s", async (_name, mode, writes) => {
		const handoff = fixture.handoff(submit);
		const ordering = {
			commit(_key: unknown, write: () => void) {
				if (mode === "lost") throw new Error("unreachable");
				// Same instant: R and W cannot be ordered, so W is refused.
				if (mode === "before" || mode === "same") return false;
				write();
				return true;
			},
		};
		const { value, records } = egress({ ordering }, handoff);
		const result = await send(value).then(
			async (response) => response.text(),
			(error: P3EgressError) => error,
		);
		expect(fixture.totals().requests).toBe(writes);
		expect(fixture.totals().authorizationHeaders).toBe(writes);
		if (writes) expect(result).toBe("hello");
		else
			expect(result).toMatchObject({
				code:
					mode === "lost"
						? "P3_EGRESS_ORDERING_UNAVAILABLE"
						: "P3_EGRESS_AUTHORITY_REVOKED",
				written: false,
			});
		expect(stages(records).at(-1)).toBe(writes ? "terminal" : "rejected");
		expect(stages(records).includes("handed-off")).toBe(Boolean(writes));
		if (!writes)
			// The refusal happened after the check and names it.
			expect(records.at(-1)).toMatchObject({
				check: { writeSeq: 1, checkSha256: expect.any(String) },
			});
	});
});

describe("protected records of facts that happened", () => {
	it("keeps zero-TTL answers of a refused round", async () => {
		fixture.dns.A = {
			addresses: [
				{ ip: "127.0.0.1", ttl: 300 },
				{ ip: "127.0.0.1", ttl: 0 },
			],
		};
		const { value, records } = egress();
		await refused(send(value), "P3_EGRESS_DNS_ZERO_TTL", records);
		expect(records[0]).toMatchObject({
			stage: "dns",
			failure: { code: "P3_EGRESS_DNS_ZERO_TTL" },
		});
		const answers = (records[0] as { answers: P3PreflightAnswerV1[] }).answers;
		expect(answers.filter((answer) => answer.ttlSeconds === 0)).toHaveLength(1);
		expect(answers).toHaveLength(3);
	});

	it("keeps the answers of successful queries when another query fails", async () => {
		fixture.dns.AAAA = { addresses: [], omitSoa: true };
		const { value, records } = egress();
		await refused(send(value), "P3_EGRESS_DNS_UNAVAILABLE", records);
		expect(records[0]).toMatchObject({
			stage: "dns",
			answers: [expect.objectContaining({ family: "A", value: "127.0.0.1" })],
			failure: {
				queries: [
					{
						resolver: fixture.resolver,
						family: "AAAA",
						code: "P3_EGRESS_DNS_UNAVAILABLE",
					},
				],
			},
		});
	});

	it("records an unconfirmed ordering after the write callback as unknown", async () => {
		// Handed to TLS but never confirmed: endpoint receipt is unknown here,
		// so only the sender's own facts are asserted. The receipt case with a
		// confirmed full request is "keeps an unknown outcome ..." below.
		const { value, records } = egress({
			ordering: {
				commit(_key, write) {
					write();
					throw new Error("lost after the callback");
				},
			},
		});
		const error = await send(value).catch((reason) => reason);
		expect(error).toMatchObject({ written: true });
		expect(stages(records)).not.toContain("rejected");
		expect(stages(records).filter((stage) => stage === "check")).toHaveLength(
			1,
		);
		expect(
			stages(records).filter((stage) => stage === "handed-off"),
		).toHaveLength(1);
		expect(records.filter((entry) => entry.stage === "terminal")).toEqual([
			expect.objectContaining({
				outcome: "unknown",
				code: "P3_EGRESS_ORDERING_UNAVAILABLE",
			}),
		]);
	});
});

describe("what was handed off, flushed and actually received", () => {
	it("separates TLS hand-off, write callback and endpoint receipt for one operation", async () => {
		const { value, records } = egress();
		await (await send(value)).text();
		const handedOff = records.find((entry) => entry.stage === "handed-off") as
			| { bytes: number; socketRef: string }
			| undefined;
		const flushed = records.find((entry) => entry.stage === "flushed") as
			| { acceptedBytes: number; socketRef: string }
			| undefined;
		expect(handedOff?.bytes).toBeGreaterThan(0);
		expect(flushed?.socketRef).toBe(handedOff?.socketRef);
		// Three separate observations; none is inferred from another. The
		// endpoint replies only after counting the full request, so its count is
		// final once the response body has been read.
		expect(fixture.observations.get("127.0.0.1")?.rawBytes).toBe(
			handedOff?.bytes,
		);
		expect(flushed?.acceptedBytes).toBe(handedOff?.bytes);
		expect(fixture.observations.get("::1")?.rawBytes).toBe(0);
	});

	it("has exactly one stoppable boundary: the single hand-off W", async () => {
		// The request is one buffer and one socket.write. Revocation can only be
		// ordered before that call; after it, no remainder is withheld. The
		// spec's "revoke after the auth header and part of the body" control
		// therefore cannot be built here and is left untested.
		const { value, records } = egress();
		await (await send(value)).text();
		expect(
			records.filter((entry) => entry.stage === "handed-off"),
		).toHaveLength(1);
		expect(records.filter((entry) => entry.stage === "check")).toHaveLength(1);
	});
});

describe("p3 model egress after W", () => {
	it("never follows a redirect and counts the first hop once", async () => {
		fixture.setResponder((_path, socket) =>
			socket.end(
				`HTTP/1.1 307 Temporary Redirect\r\nlocation: https://[::1]:${fixture.port}/next\r\ncontent-length: 0\r\n\r\n`,
			),
		);
		const { value: redirectEgress, records: redirectRecords } = egress();
		const error = await send(redirectEgress).catch((reason) => reason);
		expect(error).toMatchObject({ code: "P3_EGRESS_REDIRECT", written: true });
		expect(redirectRecords.at(-1)).toMatchObject({
			stage: "terminal",
			outcome: "failed",
			code: "P3_EGRESS_REDIRECT",
			status: 307,
		});
		expect(fixture.observations.get("127.0.0.1")?.requests).toBe(1);
		expect(fixture.observations.get("::1")?.requests).toBe(0);
		// The refused next hop received no byte at all.
		expect(fixture.observations.get("::1")?.rawBytes).toBe(0);
	});

	it("keeps an unknown outcome when the response is lost after W", async () => {
		// The endpoint counts the complete request before it disconnects, so
		// the client error is caused by that count: receipt is deterministic.
		fixture.setResponder((_path, socket) => socket.destroy());
		const { value, records } = egress();
		const error = await send(value).catch((reason) => reason);
		expect(error).toMatchObject({
			code: "P3_EGRESS_RESPONSE_INVALID",
			written: true,
		});
		const handedOff = records.find((entry) => entry.stage === "handed-off") as
			| { bytes: number }
			| undefined;
		expect(fixture.totals().requests).toBe(1);
		expect(fixture.observations.get("127.0.0.1")?.rawBytes).toBe(
			handedOff?.bytes,
		);
		expect(fixture.observations.get("::1")?.rawBytes).toBe(0);
		expect(
			stages(records).filter((stage) => stage === "handed-off"),
		).toHaveLength(1);
		expect(records.filter((entry) => entry.stage === "terminal")).toEqual([
			expect.objectContaining({ outcome: "unknown" }),
		]);
	});
});

describe("p3 answer deadlines", () => {
	const answer = (
		patch: Partial<P3PreflightAnswerV1>,
	): P3PreflightAnswerV1 => ({
		resolver: "10.0.0.10",
		name: "relay.p3.test",
		family: "A",
		kind: "address",
		value: "192.0.2.1",
		startedAt: 1_000,
		ttlSeconds: 300,
		...patch,
	});

	it("takes the earliest of alias, address and negative TTLs", () => {
		expect(
			p3AnswerDeadlineV1([
				answer({ kind: "CNAME", value: "edge.p3.test", ttlSeconds: 30 }),
				answer({ name: "edge.p3.test", ttlSeconds: 300 }),
				answer({ family: "AAAA", kind: "NODATA", ttlSeconds: 60 }),
			]),
		).toBe(31_000);
	});

	it("rejects zero, overflow and empty rounds", () => {
		for (const answers of [
			[answer({ ttlSeconds: 300 }), answer({ ttlSeconds: 0 })],
			[answer({ ttlSeconds: 0 }), answer({ ttlSeconds: 300 })],
			[answer({ ttlSeconds: 2 ** 52 })],
			[answer({ ttlSeconds: 1.5 })],
			[],
		])
			expect(() => p3AnswerDeadlineV1(answers)).toThrow(P3EgressError);
	});

	it("compares sets, keeps order changes and rejects resolver disagreement", () => {
		const base = [answer({}), answer({ value: "192.0.2.2" })];
		expect(compareP3AnswersV1(base, [...base].reverse())).toEqual([
			"192.0.2.2",
			"192.0.2.1",
		]);
		expect(() =>
			compareP3AnswersV1(
				[...base, answer({ resolver: "10.0.0.11" })],
				[...base, answer({ resolver: "10.0.0.11" })],
			),
		).toThrow(P3EgressError);
	});
});
