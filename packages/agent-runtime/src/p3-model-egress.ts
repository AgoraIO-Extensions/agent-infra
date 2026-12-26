import {
	createHash,
	type KeyObject,
	randomBytes,
	randomUUID,
	X509Certificate,
} from "node:crypto";
import { createSocket } from "node:dgram";
import { getServers } from "node:dns";
import { isIP, SocketAddress } from "node:net";
import { checkServerIdentity, connect, type TLSSocket } from "node:tls";
import {
	type P3PreflightAnswerV1,
	type P3PreflightCheckRequestV1,
	type P3PreflightCheckResultV1,
	P3PreflightCheckResultV1Schema,
	type P3PreflightHandoffV1,
	type P3PreflightRecordV1,
	type P3PreflightTargetV1,
	p3PreflightCheckSha256V1,
	p3PreflightTrustSha256V1,
	verifyP3PreflightCheckResultV1,
} from "@agent-infra/contracts/runtime/p3-preflight-v1";

/**
 * Engineering Spec §10.4.1 "实际写出前的顺序", for the #5810 p3 initial
 * installation only. One constrained HTTPS request per model attempt: fresh
 * DNS from the Pod's own resolvers, per-address TLS against the approved
 * baseline, one write on the verified socket, no reuse, retry or redirect.
 */

export type P3EgressFailureV1 =
	| "P3_EGRESS_REQUEST_INVALID"
	| "P3_EGRESS_DEADLINE"
	| "P3_EGRESS_RESOLVER_DRIFT"
	| "P3_EGRESS_DNS_UNAVAILABLE"
	| "P3_EGRESS_DNS_ZERO_TTL"
	| "P3_EGRESS_DNS_DRIFT"
	| "P3_EGRESS_TRUST_DRIFT"
	| "P3_EGRESS_PEER_MISMATCH"
	| "P3_EGRESS_TLS_UNAVAILABLE"
	| "P3_EGRESS_CHECK_DENIED"
	| "P3_EGRESS_CHECK_STALE"
	| "P3_EGRESS_AUTHORITY_REVOKED"
	| "P3_EGRESS_ORDERING_UNAVAILABLE"
	| "P3_EGRESS_REDIRECT"
	| "P3_EGRESS_RESPONSE_INVALID";

export class P3EgressError extends Error {
	constructor(
		readonly code: P3EgressFailureV1,
		/** Whether any HTTP byte of this request reached the TLS layer. */
		readonly written = false,
	) {
		super(code);
	}
}

/** Key for a single irreversible write W. */
export interface P3WriteKeyV1 {
	readonly handoffSha256: string;
	readonly operationRef: string;
	readonly attemptRef: string;
	readonly socketRef: string;
	readonly writeSeq: number;
	readonly nonce: string;
}

/**
 * The one protected mechanism that orders every original authority's
 * revocation R against W (§10.4.1 step 6). `commit` must run `write`
 * synchronously only if no R is ordered before or at W, and return whether it
 * did. No production implementation exists yet; without one W is refused.
 */
export interface P3WriteOrderingV1 {
	commit(key: P3WriteKeyV1, write: () => void): boolean;
}

/** Protected operation records; shape and completion rules are in the shared contract. */
export type P3EgressRecordV1 = P3PreflightRecordV1;

type RecordInput = P3PreflightRecordV1 extends infer R
	? R extends P3PreflightRecordV1
		? Omit<
				R,
				"v" | "handoffSha256" | "operationRef" | "attemptRef" | "seq" | "at"
			>
		: never
	: never;

export interface P3ModelEgressRequestV1 {
	readonly url: string;
	readonly headers: Readonly<Record<string, string>>;
	readonly body: string | Uint8Array;
	readonly signal: AbortSignal;
	/** Caller's synchronous authority check, run inside the same step as W. */
	readonly assertCurrent: () => void;
}

export interface P3ModelEgressV1 {
	readonly operationRef: string;
	readonly attemptRef: string;
	send(request: P3ModelEgressRequestV1): Promise<Response>;
}

export interface P3ModelEgressOptionsV1 {
	readonly handoff: P3PreflightHandoffV1;
	readonly handoffSha256: string;
	readonly operationRef: string;
	readonly attemptRef: string;
	/** PEM roots used for verification; must hash to the baseline `trustSha256`. */
	readonly trustRoots: readonly string[];
	/** The batch preflight public key rendered into this Pod. */
	readonly publicKey: KeyObject;
	/** Host delivery of one write check and its signed result. */
	readonly check: (
		request: P3PreflightCheckRequestV1,
		signal: AbortSignal,
	) => Promise<unknown>;
	/** Host execution authorization, generation, control and fence. */
	readonly assertHostCurrent: () => void;
	readonly ordering?: P3WriteOrderingV1;
	readonly record: (entry: P3EgressRecordV1) => void;
	/** Resolver list of this process; defaults to the Pod's resolv.conf view. */
	readonly resolvers?: () => readonly string[];
	readonly now?: () => number;
	readonly monotonic?: () => number;
}

let preflightLatched = false;

/**
 * Set once by the dedicated p3 preflight Host entry before any Driver opens.
 * Irreversible: afterwards neither transport may fall back to `fetch`.
 */
export function latchP3PreflightV1() {
	preflightLatched = true;
}

export function p3PreflightLatchedV1() {
	return preflightLatched;
}

const roundTripLimitMs = 1_000;
const clockToleranceMs = 50;
const dnsQueryTimeoutMs = 2_000;
const tlsTimeoutMs = 5_000;
const responseHeadLimit = 65_536;
const maximumAddresses = 16;
const maximumChain = 8;

const sha256 = (value: Uint8Array | string) =>
	createHash("sha256").update(value).digest("hex");

function fail(code: P3EgressFailureV1, written = false): never {
	throw new P3EgressError(code, written);
}

function normalizeAddress(value: string) {
	const family = isIP(value);
	if (!family || value.includes("%")) fail("P3_EGRESS_DNS_DRIFT");
	return family === 4
		? value
		: new SocketAddress({ address: value, family: "ipv6" }).address;
}

export function parseP3ResolverV1(value: string) {
	const bracket = /^\[([^\]]+)\]:(\d{1,5})$/.exec(value);
	const plain = /^([^:]+):(\d{1,5})$/.exec(value);
	const [address, port] = bracket
		? [bracket[1]!, Number(bracket[2])]
		: plain
			? [plain[1]!, Number(plain[2])]
			: [value, 53];
	if (!isIP(address) || address.includes("%") || port < 1 || port > 65_535)
		fail("P3_EGRESS_RESOLVER_DRIFT");
	return { address: normalizeAddress(address), port, family: isIP(address) };
}

function encodeName(name: string) {
	const parts = name.split(".");
	const bytes: number[] = [];
	for (const part of parts) {
		const label = Buffer.from(part, "ascii");
		if (!label.length || label.length > 63) fail("P3_EGRESS_REQUEST_INVALID");
		bytes.push(label.length, ...label);
	}
	bytes.push(0);
	return Buffer.from(bytes);
}

function readName(message: Buffer, start: number) {
	const labels: string[] = [];
	let offset = start;
	let end: number | undefined;
	for (let jumps = 0; ; ) {
		const length = message[offset];
		if (length === undefined) fail("P3_EGRESS_DNS_UNAVAILABLE");
		if ((length & 0xc0) === 0xc0) {
			const pointer = message.readUInt16BE(offset) & 0x3fff;
			end ??= offset + 2;
			if (++jumps > 32 || pointer >= message.length)
				fail("P3_EGRESS_DNS_UNAVAILABLE");
			offset = pointer;
			continue;
		}
		if (length & 0xc0) fail("P3_EGRESS_DNS_UNAVAILABLE");
		if (length === 0) {
			end ??= offset + 1;
			break;
		}
		if (offset + 1 + length > message.length) fail("P3_EGRESS_DNS_UNAVAILABLE");
		labels.push(
			message.subarray(offset + 1, offset + 1 + length).toString("latin1"),
		);
		offset += 1 + length;
	}
	return { name: labels.join(".").toLowerCase(), end };
}

type DnsRecord = {
	readonly name: string;
	readonly type: number;
	readonly ttl: number;
	readonly data: Buffer;
	readonly dataOffset: number;
};

function readRecords(message: Buffer, start: number, count: number) {
	const records: DnsRecord[] = [];
	let offset = start;
	for (let i = 0; i < count; i++) {
		const { name, end } = readName(message, offset);
		if (end + 10 > message.length) fail("P3_EGRESS_DNS_UNAVAILABLE");
		const type = message.readUInt16BE(end);
		const klass = message.readUInt16BE(end + 2);
		const ttl = message.readUInt32BE(end + 4);
		const length = message.readUInt16BE(end + 8);
		const dataOffset = end + 10;
		if (dataOffset + length > message.length) fail("P3_EGRESS_DNS_UNAVAILABLE");
		// RFC 2181: a TTL with the top bit set is treated as invalid here.
		if (klass !== 1 || ttl > 0x7fffffff) fail("P3_EGRESS_DNS_UNAVAILABLE");
		records.push({
			name,
			type,
			ttl,
			data: message.subarray(dataOffset, dataOffset + length),
			dataOffset,
		});
		offset = dataOffset + length;
	}
	return { records, end: offset };
}

/** Parse one response into ordered §10.4.1 "解析" items. Strict: unrelated records reject. */
export function parseP3DnsResponseV1(input: {
	readonly message: Buffer;
	readonly id: number;
	readonly resolver: string;
	readonly name: string;
	readonly family: "A" | "AAAA";
	readonly startedAt: number;
}): P3PreflightAnswerV1[] {
	const { message, family } = input;
	const qtype = family === "A" ? 1 : 28;
	if (message.length < 12 || message.readUInt16BE(0) !== input.id)
		fail("P3_EGRESS_DNS_UNAVAILABLE");
	const flags = message.readUInt16BE(2);
	// QR set, standard query, not truncated, NOERROR.
	if (!(flags & 0x8000) || flags & 0x7800 || flags & 0x0200 || flags & 0x000f)
		fail("P3_EGRESS_DNS_UNAVAILABLE");
	const qd = message.readUInt16BE(4);
	const an = message.readUInt16BE(6);
	const ns = message.readUInt16BE(8);
	if (qd !== 1) fail("P3_EGRESS_DNS_UNAVAILABLE");
	const question = readName(message, 12);
	if (
		question.name !== input.name ||
		question.end + 4 > message.length ||
		message.readUInt16BE(question.end) !== qtype ||
		message.readUInt16BE(question.end + 2) !== 1
	)
		fail("P3_EGRESS_DNS_UNAVAILABLE");
	const answers = readRecords(message, question.end + 4, an);
	const authority = readRecords(message, answers.end, ns);
	const result: P3PreflightAnswerV1[] = [];
	const used = new Set<DnsRecord>();
	let current = input.name;
	for (let hops = 0; ; hops++) {
		const alias = answers.records.filter(
			(record) => record.type === 5 && record.name === current,
		);
		if (alias.length > 1 || (alias.length && hops >= maximumChain))
			fail("P3_EGRESS_DNS_UNAVAILABLE");
		if (!alias.length) break;
		const record = alias[0]!;
		const target = readName(message, record.dataOffset);
		if (target.end !== record.dataOffset + record.data.length)
			fail("P3_EGRESS_DNS_UNAVAILABLE");
		used.add(record);
		result.push({
			resolver: input.resolver,
			name: current,
			family,
			kind: "CNAME",
			value: target.name,
			startedAt: input.startedAt,
			ttlSeconds: record.ttl,
		});
		current = target.name;
	}
	for (const record of answers.records) {
		if (record.type !== qtype || record.name !== current) continue;
		if (record.data.length !== (family === "A" ? 4 : 16))
			fail("P3_EGRESS_DNS_UNAVAILABLE");
		used.add(record);
		const address =
			family === "A"
				? [...record.data].join(".")
				: normalizeAddress(
						record.data.toString("hex").replace(/(.{4})(?!$)/g, "$1:"),
					);
		result.push({
			resolver: input.resolver,
			name: current,
			family,
			kind: "address",
			value: address,
			startedAt: input.startedAt,
			ttlSeconds: record.ttl,
		});
	}
	if (used.size !== answers.records.length) fail("P3_EGRESS_DNS_UNAVAILABLE");
	if (!result.some((answer) => answer.kind === "address")) {
		// NODATA needs the authority SOA; its negative TTL is min(TTL, MINIMUM).
		const soa = authority.records.filter(
			(record) =>
				record.type === 6 &&
				(current === record.name ||
					current.endsWith(`.${record.name}`) ||
					record.name === ""),
		);
		if (soa.length !== 1) fail("P3_EGRESS_DNS_UNAVAILABLE");
		const record = soa[0]!;
		const mname = readName(message, record.dataOffset);
		const rname = readName(message, mname.end);
		if (rname.end + 20 !== record.dataOffset + record.data.length)
			fail("P3_EGRESS_DNS_UNAVAILABLE");
		const minimum = message.readUInt32BE(rname.end + 16);
		result.push({
			resolver: input.resolver,
			name: current,
			family,
			kind: "NODATA",
			value: sha256(message),
			startedAt: input.startedAt,
			ttlSeconds: Math.min(record.ttl, minimum),
		});
	}
	return result;
}

function queryOnce(
	resolver: string,
	name: string,
	family: "A" | "AAAA",
	budgetMs: number,
	now: () => number,
	signal: AbortSignal,
) {
	const server = parseP3ResolverV1(resolver);
	const id = randomBytes(2).readUInt16BE(0);
	const header = Buffer.alloc(12);
	header.writeUInt16BE(id, 0);
	header.writeUInt16BE(0x0100, 2);
	header.writeUInt16BE(1, 4);
	const question = Buffer.concat([
		encodeName(name),
		Buffer.from([0, family === "A" ? 1 : 28, 0, 1]),
	]);
	const query = Buffer.concat([header, question]);
	return new Promise<P3PreflightAnswerV1[]>((resolve, reject) => {
		const socket = createSocket(server.family === 4 ? "udp4" : "udp6");
		let done = false;
		const finish = (error?: unknown, value?: P3PreflightAnswerV1[]) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			signal.removeEventListener("abort", abort);
			socket.close();
			if (error) reject(error);
			else resolve(value!);
		};
		const abort = () => finish(new P3EgressError("P3_EGRESS_DEADLINE"));
		const timer = setTimeout(
			() => finish(new P3EgressError("P3_EGRESS_DNS_UNAVAILABLE")),
			Math.max(0, Math.min(dnsQueryTimeoutMs, budgetMs)),
		);
		signal.addEventListener("abort", abort, { once: true });
		const startedAt = now();
		socket.on("error", () =>
			finish(new P3EgressError("P3_EGRESS_DNS_UNAVAILABLE")),
		);
		socket.on("message", (message, remote) => {
			// Only the resolver itself can answer; ignore spoofed sources.
			if (
				normalizeAddress(remote.address) !== server.address ||
				remote.port !== server.port
			)
				return;
			try {
				finish(
					undefined,
					parseP3DnsResponseV1({
						message,
						id,
						resolver,
						name,
						family,
						startedAt,
					}),
				);
			} catch (error) {
				finish(error);
			}
		});
		socket.send(query, server.port, server.address, (error) => {
			if (error) finish(new P3EgressError("P3_EGRESS_DNS_UNAVAILABLE"));
		});
	});
}

const answerKey = (answer: P3PreflightAnswerV1) =>
	JSON.stringify([
		answer.resolver,
		answer.name,
		answer.family,
		answer.kind,
		answer.kind === "NODATA" ? "" : answer.value,
	]);

/**
 * Earliest deadline over every answer. Any zero TTL rejects the whole round,
 * before TLS, regardless of order, duplicates or mixing with positive TTLs.
 */
export function p3AnswerDeadlineV1(answers: readonly P3PreflightAnswerV1[]) {
	if (!answers.length) fail("P3_EGRESS_DNS_UNAVAILABLE");
	let deadline = Number.MAX_SAFE_INTEGER;
	for (const answer of answers) {
		if (
			!Number.isSafeInteger(answer.ttlSeconds) ||
			answer.ttlSeconds < 0 ||
			!Number.isSafeInteger(answer.startedAt)
		)
			fail("P3_EGRESS_DNS_UNAVAILABLE");
		if (answer.ttlSeconds === 0) fail("P3_EGRESS_DNS_ZERO_TTL");
		const milliseconds = answer.ttlSeconds * 1_000;
		const end = answer.startedAt + milliseconds;
		if (!Number.isSafeInteger(milliseconds) || !Number.isSafeInteger(end))
			fail("P3_EGRESS_DNS_UNAVAILABLE");
		deadline = Math.min(deadline, end);
	}
	return deadline;
}

/** Set comparison with the approved baseline; address order may change. */
export function compareP3AnswersV1(
	baseline: readonly P3PreflightAnswerV1[],
	current: readonly P3PreflightAnswerV1[],
) {
	const expected = new Set(baseline.map(answerKey));
	const observed = new Set(current.map(answerKey));
	if (
		expected.size !== observed.size ||
		[...expected].some((key) => !observed.has(key))
	)
		fail("P3_EGRESS_DNS_DRIFT");
	// Every resolver must return the same address set per family.
	const byResolver = new Map<string, Set<string>>();
	for (const answer of current)
		if (answer.kind === "address")
			(
				byResolver.get(answer.resolver) ??
				byResolver.set(answer.resolver, new Set()).get(answer.resolver)!
			).add(`${answer.family}|${answer.value}`);
	const resolvers = new Set(current.map((answer) => answer.resolver));
	const sets = [...resolvers].map((resolver) =>
		[...(byResolver.get(resolver) ?? [])].sort().join(","),
	);
	if (!sets[0] || sets.some((value) => value !== sets[0]))
		fail("P3_EGRESS_DNS_DRIFT");
	const first = [...resolvers][0]!;
	const addresses = current
		.filter((answer) => answer.kind === "address" && answer.resolver === first)
		.map((answer) => answer.value);
	return [...new Set(addresses)];
}

function originOf(target: P3PreflightTargetV1) {
	let url: URL;
	try {
		url = new URL(target.origin);
	} catch {
		fail("P3_EGRESS_REQUEST_INVALID");
	}
	if (
		url.protocol !== "https:" ||
		url.origin !== target.origin ||
		isIP(url.hostname) ||
		url.hostname.startsWith("[")
	)
		fail("P3_EGRESS_REQUEST_INVALID");
	return { url, host: url.hostname, port: Number(url.port || 443) };
}

/** Host-side structural checks of a verified handoff's baseline and observation. */
export function assertP3HandoffTargetsV1(handoff: P3PreflightHandoffV1) {
	const { baseline, observed, binding } = handoff;
	originOf(baseline);
	if (
		baseline.templateId !== binding.template.templateId ||
		observed.templateId !== baseline.templateId ||
		observed.origin !== baseline.origin ||
		observed.trustSha256 !== baseline.trustSha256
	)
		fail("P3_EGRESS_REQUEST_INVALID");
	const addresses = compareP3AnswersV1(baseline.answers, observed.answers);
	peersFor(baseline, addresses);
	const peers = peersFor(observed, addresses);
	for (const [address, peer] of peers)
		if (
			peersFor(baseline, addresses).get(address)?.leafSha256 !== peer.leafSha256
		)
			fail("P3_EGRESS_PEER_MISMATCH");
}

function peersFor(target: P3PreflightTargetV1, addresses: readonly string[]) {
	const peers = new Map(
		target.peers.map((peer) => [normalizeAddress(peer.address), peer]),
	);
	if (
		peers.size !== target.peers.length ||
		peers.size !== addresses.length ||
		addresses.length > maximumAddresses ||
		addresses.some((address) => !peers.has(address))
	)
		fail("P3_EGRESS_PEER_MISMATCH");
	return peers;
}

function rootDigests(trustRoots: readonly string[]) {
	try {
		return trustRoots.map((pem) => sha256(new X509Certificate(pem).raw));
	} catch {
		fail("P3_EGRESS_TRUST_DRIFT");
	}
}

function openVerified(input: {
	address: string;
	host: string;
	port: number;
	ca: readonly string[];
	leafSha256: string;
	budgetMs: number;
	now: () => number;
	signal: AbortSignal;
}) {
	return new Promise<TLSSocket>((resolve, reject) => {
		const family = isIP(input.address);
		const socket = connect({
			host: input.address,
			port: input.port,
			servername: input.host,
			ca: [...input.ca],
			rejectUnauthorized: true,
			minVersion: "TLSv1.2",
			ALPNProtocols: ["http/1.1"],
			// The address is already literal; a lookup here would be a re-resolution.
			lookup: () => {
				throw new P3EgressError("P3_EGRESS_PEER_MISMATCH");
			},
		});
		let done = false;
		const finish = (error?: unknown) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			input.signal.removeEventListener("abort", abort);
			if (error) {
				socket.destroy();
				reject(error);
			} else resolve(socket);
		};
		const abort = () => finish(new P3EgressError("P3_EGRESS_DEADLINE"));
		const timer = setTimeout(
			() => finish(new P3EgressError("P3_EGRESS_TLS_UNAVAILABLE")),
			Math.max(0, Math.min(tlsTimeoutMs, input.budgetMs)),
		);
		input.signal.addEventListener("abort", abort, { once: true });
		socket.once("error", () =>
			finish(new P3EgressError("P3_EGRESS_TLS_UNAVAILABLE")),
		);
		socket.once("close", () =>
			finish(new P3EgressError("P3_EGRESS_TLS_UNAVAILABLE")),
		);
		socket.once("secureConnect", () => {
			try {
				assertPeer(socket, {
					...input,
					family,
				});
				finish();
			} catch (error) {
				finish(error);
			}
		});
	});
}

function assertPeer(
	socket: TLSSocket,
	input: {
		address: string;
		host: string;
		port: number;
		family: number;
		leafSha256: string;
		now: () => number;
	},
) {
	const cert = socket.getPeerCertificate();
	const now = input.now();
	if (
		socket.destroyed ||
		!socket.authorized ||
		(socket as TLSSocket & { servername?: string }).servername !== input.host ||
		!socket.remoteAddress ||
		normalizeAddress(socket.remoteAddress) !== input.address ||
		socket.remoteFamily !== (input.family === 4 ? "IPv4" : "IPv6") ||
		socket.remotePort !== input.port ||
		!(socket.alpnProtocol === "http/1.1" || socket.alpnProtocol === false) ||
		!cert?.raw?.length ||
		checkServerIdentity(input.host, cert) !== undefined ||
		!(Date.parse(cert.valid_from) <= now && now < Date.parse(cert.valid_to)) ||
		sha256(cert.raw) !== input.leafSha256
	)
		fail("P3_EGRESS_PEER_MISMATCH");
}

const forbiddenHeaders = new Set([
	"host",
	"content-length",
	"transfer-encoding",
	"connection",
	"keep-alive",
	"upgrade",
	"expect",
	"te",
	"trailer",
	"proxy-authorization",
	"accept-encoding",
]);
const credentialHeaders = new Set(["authorization", "x-api-key"]);

function requestBytes(
	url: URL,
	host: string,
	port: number,
	headers: Readonly<Record<string, string>>,
	body: Buffer,
) {
	const lines = [
		`POST ${url.pathname}${url.search} HTTP/1.1`,
		`host: ${port === 443 ? host : `${host}:${port}`}`,
	];
	let authorizationBytes = 0;
	// One line per header name: case variants must not produce an ambiguous request.
	const seen = new Set<string>();
	for (const [rawName, value] of Object.entries(headers)) {
		const name = rawName.toLowerCase();
		if (
			seen.has(name) ||
			!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name) ||
			/[\r\n\0]/.test(value) ||
			forbiddenHeaders.has(name)
		)
			fail("P3_EGRESS_REQUEST_INVALID");
		seen.add(name);
		const line = `${name}: ${value}`;
		if (credentialHeaders.has(name))
			authorizationBytes += Buffer.byteLength(line);
		lines.push(line);
	}
	lines.push(`content-length: ${body.length}`, "connection: close", "", "");
	const head = Buffer.from(lines.join("\r\n"), "latin1");
	return { bytes: Buffer.concat([head, body]), authorizationBytes };
}

/** The write check cannot outlive the request signal or the write deadline. */
function bounded<T>(
	promise: Promise<T>,
	signal: AbortSignal,
	budgetMs: number,
) {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(abort, budgetMs);
		function abort() {
			clearTimeout(timer);
			signal.removeEventListener("abort", abort);
			reject(new P3EgressError("P3_EGRESS_DEADLINE"));
		}
		signal.addEventListener("abort", abort, { once: true });
		promise.then(
			(value) => {
				clearTimeout(timer);
				signal.removeEventListener("abort", abort);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				signal.removeEventListener("abort", abort);
				reject(error);
			},
		);
	});
}

/** Minimal HTTP/1.1 response reader over the one verified socket. */
export function readP3HttpResponseV1(
	socket: TLSSocket,
	signal: AbortSignal,
	settle: (
		outcome: "completed" | "failed" | "unknown",
		code: string | null,
		status: number | null,
	) => void = () => {},
) {
	return new Promise<Response>((resolve, reject) => {
		let head = Buffer.alloc(0);
		let settled = false;
		const abort = () => {
			socket.destroy();
			if (!settled) {
				settled = true;
				settle("unknown", "P3_EGRESS_RESPONSE_INVALID", null);
				reject(new P3EgressError("P3_EGRESS_RESPONSE_INVALID", true));
			}
		};
		signal.addEventListener("abort", abort, { once: true });
		const failHead = () => {
			if (settled) return;
			settled = true;
			socket.destroy();
			settle("unknown", "P3_EGRESS_RESPONSE_INVALID", null);
			reject(new P3EgressError("P3_EGRESS_RESPONSE_INVALID", true));
		};
		const onClose = () => failHead();
		socket.on("close", onClose);
		socket.on("error", failHead);
		const onData = (chunk: Buffer) => {
			head = Buffer.concat([head, chunk]);
			const end = head.indexOf("\r\n\r\n");
			if (end < 0) {
				if (head.length > responseHeadLimit) failHead();
				return;
			}
			socket.off("data", onData);
			socket.pause();
			const rest = head.subarray(end + 4);
			const lines = head.subarray(0, end).toString("latin1").split("\r\n");
			const status = /^HTTP\/1\.1 ([1-5]\d\d)(?: .*)?$/.exec(lines[0] ?? "");
			if (!status) return failHead();
			const code = Number(status[1]);
			const headers = new Headers();
			for (const line of lines.slice(1)) {
				const match = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*(.*?)[ \t]*$/.exec(
					line,
				);
				if (!match) return failHead();
				headers.append(match[1]!, match[2]!);
			}
			if (code < 200) return failHead();
			if (code >= 300 && code < 400) {
				settled = true;
				socket.destroy();
				settle("failed", "P3_EGRESS_REDIRECT", code);
				reject(new P3EgressError("P3_EGRESS_REDIRECT", true));
				return;
			}
			const encoding = headers.get("content-encoding");
			const transfer = headers.get("transfer-encoding")?.toLowerCase();
			const lengthHeader = headers.get("content-length");
			if (
				(encoding && encoding.toLowerCase() !== "identity") ||
				(transfer !== undefined &&
					transfer !== null &&
					transfer !== "chunked") ||
				(transfer && lengthHeader !== null) ||
				(lengthHeader !== null && !/^\d{1,15}$/.test(lengthHeader))
			)
				return failHead();
			socket.off("close", onClose);
			socket.off("error", failHead);
			settled = true;
			resolve(
				new Response(
					bodyStream(
						socket,
						rest,
						transfer === "chunked"
							? "chunked"
							: lengthHeader !== null
								? Number(lengthHeader)
								: "close",
						signal,
						(error) =>
							settle(
								error ? "unknown" : "completed",
								error ? "P3_EGRESS_RESPONSE_INVALID" : null,
								code,
							),
					),
					{ status: code, headers },
				),
			);
		};
		socket.on("data", onData);
	});
}

function bodyStream(
	socket: TLSSocket,
	initial: Buffer,
	framing: "chunked" | "close" | number,
	signal: AbortSignal,
	onEnd: (error: boolean) => void,
) {
	let buffer = initial;
	let remaining = typeof framing === "number" ? framing : 0;
	let state: "size" | "data" | "crlf" | "trailer" | "done" =
		framing === "chunked" ? "size" : "data";
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	let finished = false;
	const end = (error?: unknown) => {
		if (finished) return;
		finished = true;
		signal.removeEventListener("abort", abort);
		socket.destroy();
		onEnd(Boolean(error));
		if (error) controller.error(error);
		else controller.close();
	};
	const abort = () =>
		end(new P3EgressError("P3_EGRESS_RESPONSE_INVALID", true));
	const pump = () => {
		try {
			for (;;) {
				if (framing === "close") {
					if (buffer.length) controller.enqueue(new Uint8Array(buffer));
					buffer = Buffer.alloc(0);
					return;
				}
				if (typeof framing === "number") {
					if (remaining === 0) return end();
					if (!buffer.length) return;
					const take = buffer.subarray(0, remaining);
					buffer = buffer.subarray(take.length);
					remaining -= take.length;
					controller.enqueue(new Uint8Array(take));
					continue;
				}
				if (state === "size") {
					const line = buffer.indexOf("\r\n");
					if (line < 0) {
						if (buffer.length > 1_024) throw new Error();
						return;
					}
					const size = /^([0-9a-fA-F]{1,8})(?:;.*)?$/.exec(
						buffer.subarray(0, line).toString("latin1"),
					);
					if (!size) throw new Error();
					remaining = Number.parseInt(size[1]!, 16);
					buffer = buffer.subarray(line + 2);
					state = remaining === 0 ? "trailer" : "data";
					continue;
				}
				if (state === "data") {
					if (!buffer.length) return;
					const take = buffer.subarray(0, remaining);
					buffer = buffer.subarray(take.length);
					remaining -= take.length;
					controller.enqueue(new Uint8Array(take));
					if (remaining === 0) state = "crlf";
					continue;
				}
				if (state === "crlf") {
					if (buffer.length < 2) return;
					if (buffer[0] !== 13 || buffer[1] !== 10) throw new Error();
					buffer = buffer.subarray(2);
					state = "size";
					continue;
				}
				if (state === "trailer") {
					const line = buffer.indexOf("\r\n");
					if (line < 0) return;
					buffer = buffer.subarray(line + 2);
					if (line === 0) {
						state = "done";
						return end();
					}
					continue;
				}
				return;
			}
		} catch {
			end(new P3EgressError("P3_EGRESS_RESPONSE_INVALID", true));
		}
	};
	return new ReadableStream<Uint8Array>({
		start(value) {
			controller = value;
			signal.addEventListener("abort", abort, { once: true });
			socket.on("data", (chunk: Buffer) => {
				buffer = Buffer.concat([buffer, chunk]);
				pump();
			});
			socket.on("end", () => {
				if (framing === "close") end();
				else if (!finished)
					end(new P3EgressError("P3_EGRESS_RESPONSE_INVALID", true));
			});
			socket.on("error", () =>
				end(new P3EgressError("P3_EGRESS_RESPONSE_INVALID", true)),
			);
			socket.on("close", () => {
				if (framing === "close") end();
				else if (!finished)
					end(new P3EgressError("P3_EGRESS_RESPONSE_INVALID", true));
			});
			pump();
			socket.resume();
		},
		cancel() {
			// The consumer stopped reading: the result is not confirmed.
			if (!finished) onEnd(true);
			finished = true;
			signal.removeEventListener("abort", abort);
			socket.destroy();
		},
	});
}

/**
 * Bind one model operation/attempt to the verified handoff. Each `send` is
 * one attempt and may be used once; a reconnect or retry needs a new egress.
 */
export function createP3ModelEgressV1(
	options: P3ModelEgressOptionsV1,
): P3ModelEgressV1 {
	const now = options.now ?? Date.now;
	const monotonic = options.monotonic ?? (() => performance.now());
	const resolvers = options.resolvers ?? getServers;
	let used = false;
	let seq = 0;
	let issued: {
		socketRef: string;
		writeSeq: number;
		checkSha256: string;
	} | null = null;
	let terminal = false;
	const emit = (entry: RecordInput) => {
		try {
			options.record({
				v: 1,
				handoffSha256: options.handoffSha256,
				operationRef: options.operationRef,
				attemptRef: options.attemptRef,
				seq: ++seq,
				at: now(),
				...entry,
			} as P3PreflightRecordV1);
		} catch {
			// The record is observational; the refusal stands either way.
		}
	};
	const settle = (
		outcome: "completed" | "failed" | "unknown",
		code: string | null,
		status: number | null,
	) => {
		if (terminal) return;
		terminal = true;
		emit({ stage: "terminal", outcome, code, status });
	};
	const reject = (code: P3EgressFailureV1): never => {
		emit({
			stage: "rejected",
			code,
			check: issued,
			authorizationBytes: 0,
			bodyBytes: 0,
		});
		fail(code);
	};
	return {
		operationRef: options.operationRef,
		attemptRef: options.attemptRef,
		async send(request) {
			const sockets: TLSSocket[] = [];
			let written = false;
			try {
				if (used) fail("P3_EGRESS_REQUEST_INVALID");
				used = true;
				const { handoff } = options;
				const { baseline, binding } = handoff;
				const { url: originUrl, host, port } = originOf(baseline);
				let url: URL;
				try {
					url = new URL(request.url);
				} catch {
					fail("P3_EGRESS_REQUEST_INVALID");
				}
				if (
					url.origin !== originUrl.origin ||
					url.username ||
					url.password ||
					url.hash
				)
					fail("P3_EGRESS_REQUEST_INVALID");
				const remaining = (deadline: number) => {
					const left = Math.min(deadline, binding.deadline) - now();
					if (left <= 0 || request.signal.aborted) fail("P3_EGRESS_DEADLINE");
					return left;
				};
				remaining(binding.deadline);
				try {
					request.assertCurrent();
					options.assertHostCurrent();
				} catch {
					fail("P3_EGRESS_AUTHORITY_REVOKED");
				}

				// 1. Same Pod, same resolvers as the approval and the executor.
				const servers = [...resolvers()];
				const expectedResolvers = new Set(
					baseline.answers.map((answer) => answer.resolver),
				);
				if (
					!servers.length ||
					new Set(servers).size !== servers.length ||
					servers.length !== expectedResolvers.size ||
					servers.some((server) => !expectedResolvers.has(server))
				)
					fail("P3_EGRESS_RESOLVER_DRIFT");
				const queries = servers.flatMap((resolver) =>
					(["A", "AAAA"] as const).map((family) => ({ resolver, family })),
				);
				const budget = remaining(binding.deadline);
				const rounds = await Promise.allSettled(
					queries.map(({ resolver, family }) =>
						queryOnce(resolver, host, family, budget, now, request.signal),
					),
				);
				// Keep every legal answer already obtained, zero TTLs included.
				const answers = rounds.flatMap((round) =>
					round.status === "fulfilled" ? round.value : [],
				);
				const failed = rounds.flatMap((round, index) =>
					round.status === "rejected"
						? [
								{
									...queries[index]!,
									code:
										round.reason instanceof P3EgressError
											? round.reason.code
											: "P3_EGRESS_DNS_UNAVAILABLE",
								},
							]
						: [],
				);
				if (failed.length) {
					emit({
						stage: "dns",
						answers,
						failure: { code: failed[0]!.code, queries: failed },
					});
					fail(failed[0]!.code as P3EgressFailureV1);
				}
				let dnsDeadline: number;
				let addresses: string[];
				try {
					dnsDeadline = p3AnswerDeadlineV1(answers);
					addresses = compareP3AnswersV1(baseline.answers, answers);
				} catch (error) {
					emit({
						stage: "dns",
						answers,
						failure: {
							code:
								error instanceof P3EgressError
									? error.code
									: "P3_EGRESS_DNS_UNAVAILABLE",
							queries: [],
						},
					});
					throw error;
				}
				emit({ stage: "dns", answers, failure: null });
				remaining(dnsDeadline);

				// 2. Trust roots and per-address certificate baseline.
				if (
					p3PreflightTrustSha256V1(rootDigests(options.trustRoots)) !==
					baseline.trustSha256
				)
					fail("P3_EGRESS_TRUST_DRIFT");
				const peers = peersFor(baseline, addresses);
				let certificateDeadline = Number.MAX_SAFE_INTEGER;
				for (const peer of peers.values()) {
					if (!(peer.verifiedAt <= now() && now() < peer.expiresAt))
						fail("P3_EGRESS_PEER_MISMATCH");
					certificateDeadline = Math.min(certificateDeadline, peer.expiresAt);
				}
				const opened = await Promise.allSettled(
					addresses.map((address) =>
						openVerified({
							address,
							host,
							port,
							ca: options.trustRoots,
							leafSha256: peers.get(address)!.leafSha256,
							budgetMs: remaining(Math.min(dnsDeadline, certificateDeadline)),
							now,
							signal: request.signal,
						}).then((socket) => {
							sockets.push(socket);
							return socket;
						}),
					),
				);
				const failure = opened.find((result) => result.status === "rejected");
				if (failure) throw (failure as PromiseRejectedResult).reason;
				const verified = new Map(
					opened.map((result, index) => [
						addresses[index]!,
						(result as PromiseFulfilledResult<TLSSocket>).value,
					]),
				);
				// The first address in the current answer order carries the request.
				const address = addresses[0]!;
				const socket = verified.get(address)!;
				for (const [other, value] of verified)
					if (other !== address) value.destroy();
				const writeDeadline = Math.min(
					binding.deadline,
					dnsDeadline,
					certificateDeadline,
				);
				remaining(writeDeadline);

				// 3. One write: authentication header and body together.
				const body =
					typeof request.body === "string"
						? Buffer.from(request.body, "utf8")
						: Buffer.from(request.body);
				const { bytes, authorizationBytes } = requestBytes(
					url,
					host,
					port,
					request.headers,
					body,
				);
				const key: P3WriteKeyV1 = {
					handoffSha256: options.handoffSha256,
					operationRef: options.operationRef,
					attemptRef: options.attemptRef,
					socketRef: randomUUID(),
					writeSeq: 1,
					nonce: randomBytes(16).toString("base64url"),
				};
				const checkRequest: P3PreflightCheckRequestV1 = {
					v: 1,
					purpose: "p3-5810-check",
					...key,
					deadline: writeDeadline,
				};
				const checkSha256 = p3PreflightCheckSha256V1(checkRequest);
				issued = {
					socketRef: key.socketRef,
					writeSeq: key.writeSeq,
					checkSha256,
				};
				emit({ stage: "check", ...issued });
				const issuedAt = monotonic();
				const issuedWall = now();
				let result: P3PreflightCheckResultV1;
				try {
					const parsed = P3PreflightCheckResultV1Schema.safeParse(
						await bounded(
							options.check(checkRequest, request.signal),
							request.signal,
							remaining(writeDeadline),
						),
					);
					if (!parsed.success) fail("P3_EGRESS_CHECK_DENIED");
					result = parsed.data;
				} catch (error) {
					if (error instanceof P3EgressError) throw error;
					fail("P3_EGRESS_CHECK_DENIED");
				}
				if (
					result.checkSha256 !== checkSha256 ||
					!verifyP3PreflightCheckResultV1(result, options.publicKey) ||
					result.decision !== "allow"
				)
					fail("P3_EGRESS_CHECK_DENIED");

				// 4. W. Everything below runs in one synchronous step.
				const commit = () => {
					const elapsed = monotonic() - issuedAt;
					const at = now();
					if (
						!(elapsed >= 0 && elapsed < roundTripLimitMs) ||
						Math.abs(at - issuedWall - elapsed) > clockToleranceMs
					)
						fail("P3_EGRESS_CHECK_STALE");
					if (
						!(result.checkedAt <= at) ||
						!(at + clockToleranceMs < result.expiresAt) ||
						!(
							result.expiresAt <=
							Math.min(
								checkRequest.deadline,
								result.checkedAt + roundTripLimitMs,
							)
						) ||
						!(at < writeDeadline)
					)
						fail("P3_EGRESS_CHECK_STALE");
					if (request.signal.aborted) fail("P3_EGRESS_DEADLINE");
					assertPeer(socket, {
						address,
						host,
						port,
						family: isIP(address),
						leafSha256: peers.get(address)!.leafSha256,
						now,
					});
					if (!socket.writable || written) fail("P3_EGRESS_PEER_MISMATCH");
					try {
						request.assertCurrent();
						options.assertHostCurrent();
					} catch {
						fail("P3_EGRESS_AUTHORITY_REVOKED");
					}
					if (!options.ordering) fail("P3_EGRESS_ORDERING_UNAVAILABLE");
					let committed = false;
					let accepted: boolean;
					try {
						accepted = options.ordering.commit(key, () => {
							committed = true;
							written = true;
							const write = issued as NonNullable<typeof issued>;
							socket.write(bytes, (error) => {
								// Only a successful callback confirms the bytes left this process.
								if (!error)
									emit({
										stage: "flushed",
										...write,
										acceptedBytes: bytes.length,
									});
							});
							emit({
								stage: "handed-off",
								...write,
								bytes: bytes.length,
								authorizationBytes,
								bodyBytes: body.length,
							});
						});
					} catch {
						// Lost or failed ordering cannot order R against W.
						fail("P3_EGRESS_ORDERING_UNAVAILABLE", written);
					}
					if (!accepted || !committed)
						fail("P3_EGRESS_AUTHORITY_REVOKED", written);
					return at;
				};
				commit();
				return await readP3HttpResponseV1(socket, request.signal, settle);
			} catch (error) {
				for (const socket of sockets) socket.destroy();
				if (written) {
					// Handed off, result not confirmed: reconcile the original operation only.
					settle(
						"unknown",
						error instanceof P3EgressError
							? error.code
							: "P3_EGRESS_RESPONSE_INVALID",
						null,
					);
					if (error instanceof P3EgressError && error.written) throw error;
					throw new P3EgressError("P3_EGRESS_RESPONSE_INVALID", true);
				}
				return reject(
					error instanceof P3EgressError
						? error.code
						: "P3_EGRESS_TLS_UNAVAILABLE",
				);
			}
		},
	};
}
