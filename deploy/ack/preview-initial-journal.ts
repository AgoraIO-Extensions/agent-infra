import assert from "node:assert/strict";
import { createHash, type KeyObject } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { runtimeRequestDigestV4 } from "../../packages/contracts/src/runtime/index.ts";
import type { initialHostIntent } from "./template-model-egress.ts";

const drift = "PREFLIGHT_NETWORK_DRIFT";
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const same = (left: unknown, right: unknown) => assert(isDeepStrictEqual(left, right), drift);
type Original = ReturnType<typeof initialHostIntent>;
type Reference = { operationRef: string; attemptRef: string };
export type InitialAttempt = Reference & { kind: "model"; executionId: string };
type Check = Reference & { socketRef: string; writeSeq: number; checkSha256: string; deadline: number };
const key = ({ operationRef, attemptRef }: Reference) => JSON.stringify([operationRef, attemptRef]);
const path = "/internal/runtime/p3-preflight/v1/";
export type ReadInitialHost = (path: string, body: object) => Promise<string>;

// Load only the shared contract in the executor's own tree. The fixed release
// has no such consumer. Never evaluate a schema supplied by a Pod or a Job.
async function contract() {
	try {
		return await import(new URL("../../packages/contracts/src/runtime/p3-preflight-v1.ts", import.meta.url).href);
	} catch {
		throw new Error("PREFLIGHT_RUNTIME_PROTOCOL_UNSUPPORTED");
	}
}

// Consume the signed handoff and strict Host responses for reconciliation.
// This reader does not issue approvals, send V4 or sign an allow decision.
export async function initialHostJournal(readOriginal: () => Original, publicKey: KeyObject, hostNonce: string, handoff: unknown) {
	const v1 = await contract();
	const original = structuredClone(readOriginal());
	const { scope, binding, submittedAt } = original;
	assert(publicKey.type === "public" && publicKey.asymmetricKeyType === "ed25519" &&
		hash(publicKey.export({ type: "spki", format: "pem" })) === scope.grantPublicKeySha256, drift);
	const signed = v1.P3PreflightHandoffV1Schema.parse(handoff);
	assert(v1.verifyP3PreflightHandoffV1(signed, publicKey), drift);
	same(signed.binding, { ...binding, hostNonce });
	for (const target of [signed.baseline, signed.observed]) {
		assert(target.templateId === binding.template.templateId && hash(target.origin) === original.originSha256, drift);
		same(target.peers.map(({ address }: { address: string }) => hash(address)).sort(), original.addresses);
	}
	const { businessRequest, privateKeyField } = signed.submit;
	assert(businessRequest.executionId === binding.executionId && privateKeyField.context.grantId === binding.grantId &&
		privateKeyField.context.requestDigest === binding.requestDigest &&
		await runtimeRequestDigestV4(businessRequest) === binding.requestDigest, drift);
	const handoffSha256 = v1.p3PreflightHandoffSha256V1(signed);
	const pull = Object.freeze({ v: 1, handoffSha256 });
	const checks = new Map<string, Check>();
	const sockets = new Set<string>();
	const nonces = new Set<string>();
	let reconciling = false;
	function check(text: string, attempt: InitialAttempt) {
		assert(!reconciling, drift);
		const { request } = v1.P3PreflightCheckPullResponseV1Schema.parse(v1.parseP3PreflightJsonV1(text));
		if (!request) return null;
		const { operationRef, attemptRef, socketRef, writeSeq, nonce, deadline } = request;
		const id = key(request);
		// The current Host submits one buffer once per attempt. A second
		// write, even on a new socket, needs a different reviewed protocol.
		same(readOriginal(), original);
		assert(attempt.kind === "model" && attempt.executionId === binding.executionId && key(attempt) === id &&
			request.handoffSha256 === handoffSha256 && writeSeq === 1 && !checks.has(id) &&
			!sockets.has(socketRef) && !nonces.has(nonce) && submittedAt <= Date.now() &&
			Date.now() < deadline && deadline <= binding.deadline, drift);
		const checkSha256 = v1.p3PreflightCheckSha256V1(request);
		checks.set(id, { operationRef, attemptRef, socketRef, writeSeq, checkSha256, deadline });
		sockets.add(socketRef);
		nonces.add(nonce);
		return { request, checkSha256 };
	}

	// The caller supplies original model attempts from the same execution,
	// not a list inferred from Host records. A missing row is not zero bytes.
	const known = new Map<string, ReturnType<typeof initialAttemptEffect>>();
	let prefix = { length: 0, digest: hash("[]") };
	function read(text: string, attempts: readonly InitialAttempt[]) {
		const { records } = v1.P3PreflightRecordsResponseV1Schema.parse(v1.parseP3PreflightJsonV1(text));
		assert(records.length >= prefix.length && hash(JSON.stringify(records.slice(0, prefix.length))) === prefix.digest, drift);
		const groups = new Map(attempts.map(attempt => [key(attempt), [] as typeof records]));
		for (const record of records) {
			const rows = groups.get(key(record));
			assert(record.handoffSha256 === handoffSha256 && rows && record.seq === rows.length + 1 &&
				(rows.at(-1)?.at ?? submittedAt) <= record.at && record.at <= Date.now(), drift);
			rows.push(record);
		}
		const effects = attempts.map(attempt => {
			const id = key(attempt);
			const rows = groups.get(id)!;
			const expected = checks.get(id);
			return initialAttemptEffect(attempt, submittedAt, expected, rows);
		});
		return { effects, prefix: { length: records.length, digest: hash(JSON.stringify(records)) } };
	}
	const verifyNonce = (text: string) => {
		assert(v1.P3PreflightNonceResponseV1Schema.parse(v1.parseP3PreflightJsonV1(text)).hostNonce === hostNonce, drift);
	};
	async function next(post: ReadInitialHost, attempt: InitialAttempt) {
		same(readOriginal(), original);
		verifyNonce(await post(path + "nonce", {}));
		return check(await post(path + "checks/next", pull), attempt);
	}
	async function beforeCleanup(post: ReadInitialHost, attempts: readonly InitialAttempt[]) {
		reconciling = true;
		const ids = new Set(attempts.map(key));
		assert(attempts.every(item => item.kind === "model" && item.executionId === binding.executionId &&
			item.operationRef && item.attemptRef) && ids.size > 0 && ids.size === attempts.length &&
			[...checks.keys(), ...known.keys()].every(id => ids.has(id)), drift);
		try {
			same(readOriginal(), original);
			verifyNonce(await post(path + "nonce", {}));
			const result = read(await post(path + "records", pull), attempts);
			same(readOriginal(), original);
			// A lost final reply cannot erase the already matched write. A
			// returned but invalid nonce (or a changed instance) is different:
			// never attribute the new rows to the original Host in that case.
			const nonce = await post(path + "nonce", {}).catch(() => undefined);
			if (nonce !== undefined) verifyNonce(nonce);
			prefix = result.prefix;
			attempts.forEach((attempt, index) => known.set(key(attempt), { ...result.effects[index]! }));
			if (nonce === undefined) throw new Error(drift);
			return { scope, handoffSha256, recordsAvailable: true, effects: result.effects };
		} catch {
			// Lost tunnel, restarted Host, malformed or truncated records: never
			// publish an empty success or erase an already observed byte count.
			const effects = attempts.map(attempt => {
				const id = key(attempt);
				const prior = known.get(id) ?? initialAttemptEffect(attempt, submittedAt, checks.get(id), []);
				return { ...prior, outcome: "unknown" };
			});
			return { scope, handoffSha256, recordsAvailable: false, effects };
		}
	}
	return { next, beforeCleanup };
}

// This reducer only sees records parsed by the canonical contract. It cannot
// authorize a write, recover a lost attempt, or infer an upstream acceptance.
type ParsedRecord = ReturnType<Awaited<ReturnType<typeof contract>>["P3PreflightRecordV1Schema"]["parse"]>;
export function initialAttemptEffect(attempt: Reference, submittedAt: number, expected: Check | undefined,
	rows: readonly ParsedRecord[]) {
	const effect = { operationSha256: hash(attempt.operationRef), attemptSha256: hash(attempt.attemptRef),
		checkSha256: expected?.checkSha256 };
	let index = 0;
	const take = (stage: string) => rows[index]?.stage === stage ? rows[index++] : undefined;
	const dns = take("dns");
	const issued = take("check");
	const ref = expected && { socketRef: expected.socketRef, writeSeq: expected.writeSeq, checkSha256: expected.checkSha256 };
	const matchWrite = (row: typeof issued) => {
		assert(row && ref, drift);
		same({ socketRef: row.socketRef, writeSeq: row.writeSeq, checkSha256: row.checkSha256 }, ref);
	};
	if (issued) {
		assert(dns && !dns.failure && dns.answers.length && expected && issued.at < expected.deadline, drift);
		for (const answer of dns.answers) {
			const until = answer.startedAt + 1_000 * answer.ttlSeconds;
			assert(submittedAt <= answer.startedAt && answer.startedAt <= dns.at && Number.isSafeInteger(until) &&
				expected.deadline <= until, drift);
		}
		matchWrite(issued);
	}
	const rejected = take("rejected");
	if (rejected) {
		assert(index === rows.length && Boolean(expected) === Boolean(issued) &&
			rejected.authorizationBytes === 0 && rejected.bodyBytes === 0, drift);
		same(rejected.check, ref ?? null);
		return { ...effect, outcome: "rejected", handedOffBytes: 0, flushedBytes: 0 };
	}
	const sent = take("handed-off");
	if (sent) {
		assert(issued && sent.authorizationBytes > 0 && sent.bodyBytes > 0 &&
			sent.authorizationBytes <= sent.bytes - sent.bodyBytes, drift);
		matchWrite(sent);
	}
	// The synchronous orderer may lose its reply after socket.write.
	// In that case terminal(unknown) can precede the asynchronous
	// write callback. Keep both facts without upgrading the outcome.
	const earlyTerminal = take("terminal");
	const flushed = take("flushed");
	if (flushed) {
		assert(sent && Number.isSafeInteger(flushed.acceptedBytes) &&
			flushed.acceptedBytes >= 0 && flushed.acceptedBytes <= sent.bytes, drift);
		matchWrite(flushed);
	}
	const terminal = earlyTerminal ?? take("terminal");
	assert(index === rows.length && (!terminal || sent), drift);
	const complete = sent && flushed && flushed.acceptedBytes === sent.bytes && terminal && terminal.status !== null;
	// Even a completed HTTP response and full flush establish neither
	// a peer's accepted prefix nor the business outcome of the Turn.
	return { ...effect, handedOffBytes: sent?.bytes, flushedBytes: flushed?.acceptedBytes,
		authorizationBytes: sent?.authorizationBytes, bodyBytes: sent?.bodyBytes,
		outcome: complete ? terminal.outcome : "unknown", status: terminal?.status };
}
