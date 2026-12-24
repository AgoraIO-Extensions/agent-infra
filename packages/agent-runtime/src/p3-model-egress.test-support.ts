import { execFile } from "node:child_process";
import {
	createHash,
	generateKeyPairSync,
	randomBytes,
	randomUUID,
	sign,
} from "node:crypto";
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createSecureContext,
	createServer,
	type Server,
	type TLSSocket,
} from "node:tls";
import { promisify } from "node:util";
import {
	type P3PreflightAnswerV1,
	type P3PreflightCheckRequestV1,
	type P3PreflightCheckResultV1,
	type P3PreflightHandoffV1,
	p3PreflightCheckSha256V1,
	p3PreflightHandoffSha256V1,
	p3PreflightHandoffSigningBytesV1,
	p3PreflightResultSigningBytesV1,
	p3PreflightTrustSha256V1,
} from "@agent-infra/contracts/runtime/p3-preflight-v1";
import type { P3WriteOrderingV1 } from "./p3-model-egress.js";

/**
 * Isolated controlled endpoint for §10.4.1: a local UDP resolver, a synthetic
 * CA and one TLS endpoint per loopback address on the same port. No host DNS,
 * trust store, proxy or remote service is touched.
 */
export const p3Host = "relay.p3.test";
const run = promisify(execFile);
const sha256 = (value: Uint8Array | string) =>
	createHash("sha256").update(value).digest("hex");

async function certificates(root: string) {
	const file = (name: string) => join(root, name);
	const ec = [
		"-newkey",
		"ec",
		"-pkeyopt",
		"ec_paramgen_curve:prime256v1",
		"-nodes",
	];
	const ca = async (name: string) =>
		run("openssl", [
			"req",
			"-x509",
			...ec,
			"-keyout",
			file(`${name}.key`),
			"-out",
			file(`${name}.pem`),
			// The default req configuration already marks the root as a CA.
			"-days",
			"1",
			"-subj",
			`/CN=${name}`,
		]);
	await ca("ca");
	await ca("other-ca");
	await writeFile(file("ext"), `subjectAltName=DNS:${p3Host}\n`);
	await writeFile(file("wrong-ext"), "subjectAltName=DNS:other.p3.test\n");
	const leaf = async (name: string, issuer: string, ext: string) => {
		await run("openssl", [
			"req",
			"-new",
			...ec,
			"-keyout",
			file(`${name}.key`),
			"-out",
			file(`${name}.csr`),
			"-subj",
			`/CN=${name}`,
		]);
		await run("openssl", [
			"x509",
			"-req",
			"-in",
			file(`${name}.csr`),
			"-CA",
			file(`${issuer}.pem`),
			"-CAkey",
			file(`${issuer}.key`),
			"-CAcreateserial",
			"-out",
			file(`${name}.pem`),
			"-days",
			"1",
			"-extfile",
			file(ext),
		]);
	};
	await leaf("leaf4", "ca", "ext");
	await leaf("leaf6", "ca", "ext");
	await leaf("rotated", "ca", "ext");
	await leaf("wrong-name", "ca", "wrong-ext");
	const read = async (name: string) => ({
		cert: await readFile(file(`${name}.pem`), "utf8"),
		key: await readFile(file(`${name}.key`), "utf8"),
	});
	return {
		ca: await read("ca"),
		otherCa: await read("other-ca"),
		leaf4: await read("leaf4"),
		leaf6: await read("leaf6"),
		rotated: await read("rotated"),
		wrongName: await read("wrong-name"),
	};
}

const derSha256 = (pem: string) =>
	sha256(Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ""), "base64"));

/**
 * Non-sensitive placeholder generated per test run. It only has to satisfy the
 * V4 private field shape; nothing ever authenticates with it.
 */
function syntheticRelayKey() {
	return `synthetic-${randomBytes(12).toString("hex")}`;
}

/** A structurally valid V4 submit for this fixture's execution and selection. */
export function p3Submit(requestDigest = "2".repeat(64)) {
	const request = {
		schemaVersion: 4 as const,
		requestId: "request-1",
		traceId: "trace-1",
		principal: { kind: "user" as const, id: "alice" },
		executionSource: "web" as const,
		channelId: "web",
		agentId: "agent-1",
		conversationId: "conversation-1",
		executionId: "execution-1",
		turnId: "turn-1",
		sessionGeneration: 1,
		hostSessionRef: null,
		operation: {
			kind: "execution" as const,
			id: "execution-1",
			deliveryFence: 1,
			executionDeliveryFence: 1,
		},
		grant: {
			schemaVersion: 4 as const,
			format: "runtime-execution-jws" as const,
			token: "a.b.c",
		},
		keyBinding: {
			purpose: "personal" as const,
			subjectId: "alice",
			ciphertextRef: "key-1",
			version: 1,
		},
		input: { text: "hello", attachments: [] },
		selection: {
			schemaVersion: 1 as const,
			modelOptionId: "option-1",
			reasoningLevel: "medium",
		},
	};
	const {
		input: _input,
		selection: _selection,
		grant: _grant,
		schemaVersion: _v,
		...context
	} = request;
	return {
		businessRequest: request,
		privateKeyField: {
			schemaVersion: 1 as const,
			context: { ...context, grantId: "grant-1", requestDigest },
			keyDelivery: { relayKey: syntheticRelayKey() },
		},
	} as unknown as P3PreflightHandoffV1["submit"];
}

export type DnsPlan = {
	cname?: { readonly target: string; readonly ttl: number };
	addresses: readonly { readonly ip: string; readonly ttl: number }[];
	/** Negative TTL from the SOA when no address is returned. */
	soaTtl?: number;
	omitSoa?: true;
	truncated?: true;
	rcode?: number;
	silent?: true;
};

function name(value: string) {
	return Buffer.concat([
		...value
			.split(".")
			.map((label) =>
				Buffer.concat([Buffer.from([label.length]), Buffer.from(label)]),
			),
		Buffer.from([0]),
	]);
}

function rr(owner: string, type: number, ttl: number, data: Buffer) {
	const fixed = Buffer.alloc(10);
	fixed.writeUInt16BE(type, 0);
	fixed.writeUInt16BE(1, 2);
	fixed.writeUInt32BE(ttl, 4);
	fixed.writeUInt16BE(data.length, 8);
	return Buffer.concat([name(owner), fixed, data]);
}

function ipBytes(ip: string) {
	if (ip.includes(":")) {
		const [head, tail = ""] = ip.split("::");
		const left = head ? head.split(":") : [];
		const right = tail ? tail.split(":") : [];
		const groups = [
			...left,
			...Array(8 - left.length - right.length).fill("0"),
			...right,
		];
		return Buffer.from(groups.map((g) => g.padStart(4, "0")).join(""), "hex");
	}
	return Buffer.from(ip.split(".").map(Number));
}

function answer(query: Buffer, plan: DnsPlan) {
	const id = query.readUInt16BE(0);
	let offset = 12;
	while (query[offset]) offset += query[offset]! + 1;
	const question = query.subarray(12, offset + 5);
	const qtype = query.readUInt16BE(offset + 1);
	const labels: string[] = [];
	for (let i = 12; query[i]; i += query[i]! + 1)
		labels.push(query.subarray(i + 1, i + 1 + query[i]!).toString());
	const qname = labels.join(".");
	const answers: Buffer[] = [];
	let owner = qname;
	if (plan.cname) {
		answers.push(rr(owner, 5, plan.cname.ttl, name(plan.cname.target)));
		owner = plan.cname.target;
	}
	for (const { ip, ttl } of plan.addresses)
		answers.push(rr(owner, ip.includes(":") ? 28 : 1, ttl, ipBytes(ip)));
	const authority: Buffer[] = [];
	if (!plan.addresses.length && !plan.omitSoa) {
		const soa = Buffer.concat([
			name("ns.p3.test"),
			name("admin.p3.test"),
			Buffer.alloc(20),
		]);
		soa.writeUInt32BE(plan.soaTtl ?? 60, soa.length - 4);
		authority.push(rr("p3.test", 6, plan.soaTtl ?? 60, soa));
	}
	const header = Buffer.alloc(12);
	header.writeUInt16BE(id, 0);
	header.writeUInt16BE(
		0x8180 | (plan.truncated ? 0x0200 : 0) | (plan.rcode ?? 0),
		2,
	);
	header.writeUInt16BE(1, 4);
	header.writeUInt16BE(answers.length, 6);
	header.writeUInt16BE(authority.length, 8);
	void qtype;
	return Buffer.concat([header, question, ...answers, ...authority]);
}

export type EndpointObservation = {
	readonly address: string;
	connections: number;
	requests: number;
	authorizationHeaders: number;
	bodyBytes: number;
	/** Raw bytes the controlled endpoint actually received after the handshake. */
	rawBytes: number;
	paths: string[];
};

export async function p3EgressFixture() {
	const root = await mkdtemp(join(tmpdir(), "p3-egress-"));
	const certs = await certificates(root);
	const dns: { A: DnsPlan; AAAA: DnsPlan } = {
		A: { addresses: [{ ip: "127.0.0.1", ttl: 300 }] },
		AAAA: { addresses: [{ ip: "::1", ttl: 300 }] },
	};
	let dnsQueries = 0;
	let onDnsQuery: () => void = () => {};
	const udp: UdpSocket = createSocket("udp4");
	udp.on("message", (message, remote) => {
		dnsQueries++;
		onDnsQuery();
		const offset = (() => {
			let i = 12;
			while (message[i]) i += message[i]! + 1;
			return i;
		})();
		const plan = message.readUInt16BE(offset + 1) === 28 ? dns.AAAA : dns.A;
		if (plan.silent) return;
		udp.send(answer(message, plan), remote.port, remote.address);
	});
	await new Promise<void>((resolve) => udp.bind(0, "127.0.0.1", resolve));
	const resolver = `127.0.0.1:${udp.address().port}`;

	type Handler = (path: string, socket: TLSSocket) => void;
	let respond: Handler = (_path, socket) => {
		socket.end(
			"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n" +
				"5\r\nhello\r\n0\r\n\r\n",
		);
	};
	let onSecure: (address: string) => void = () => {};
	const observations = new Map<string, EndpointObservation>();
	let epoch = 0;
	let stale = 0;
	const accepted = new Set<Socket>();
	const servers: Server[] = [];
	const presented: { [address: string]: { cert: string; key: string } } = {
		"127.0.0.1": certs.leaf4,
		"::1": certs.leaf6,
	};
	const serve = (address: string, port: number) =>
		new Promise<number>((resolve, reject) => {
			const observation: EndpointObservation = {
				address,
				connections: 0,
				requests: 0,
				authorizationHeaders: 0,
				bodyBytes: 0,
				rawBytes: 0,
				paths: [],
			};
			observations.set(address, observation);
			const server = createServer(
				{
					SNICallback: (_servername, callback) => {
						callback(null, createSecureContext(presented[address]!));
					},
					...presented[address]!,
				},
				(socket) => {
					// Bytes from a connection opened before the last reset() never
					// count toward the current case.
					const opened = epoch;
					if (opened !== epoch) return;
					observation.connections++;
					onSecure(address);
					let buffer = Buffer.alloc(0);
					socket.on("data", (chunk: Buffer) => {
						if (opened !== epoch) {
							stale += chunk.length;
							return;
						}
						observation.rawBytes += chunk.length;
						buffer = Buffer.concat([buffer, chunk]);
						const end = buffer.indexOf("\r\n\r\n");
						if (end < 0) return;
						const head = buffer.subarray(0, end).toString("latin1");
						const length = Number(
							/content-length: (\d+)/i.exec(head)?.[1] ?? 0,
						);
						if (buffer.length < end + 4 + length) return;
						observation.requests++;
						if (/^(authorization|x-api-key):/im.test(head))
							observation.authorizationHeaders++;
						observation.bodyBytes += length;
						observation.paths.push(head.split(" ")[1]!);
						respond(head.split(" ")[1]!, socket);
					});
					socket.on("error", () => {});
				},
			);
			server.on("tlsClientError", () => {});
			// Track every accepted TCP connection so reset() can close them all,
			// including handshakes still in flight from an earlier case.
			server.on("connection", (raw: Socket) => {
				accepted.add(raw);
				raw.once("close", () => accepted.delete(raw));
			});
			server.once("error", reject);
			server.listen(port, address, () => {
				servers.push(server);
				resolve((server.address() as { port: number }).port);
			});
		});
	const port = await serve("127.0.0.1", 0);
	await serve("::1", port);
	const origin = `https://${p3Host}:${port}`;

	const batch = generateKeyPairSync("ed25519");
	const leafSha = (address: string) => derSha256(presented[address]!.cert);
	const trustSha256 = p3PreflightTrustSha256V1([derSha256(certs.ca.cert)]);
	const baselineAnswers = (now: number): P3PreflightAnswerV1[] => [
		{
			resolver,
			name: p3Host,
			family: "A",
			kind: "address",
			value: "127.0.0.1",
			startedAt: now,
			ttlSeconds: 300,
		},
		{
			resolver,
			name: p3Host,
			family: "AAAA",
			kind: "address",
			value: "::1",
			startedAt: now,
			ttlSeconds: 300,
		},
	];
	const target = (now: number) => ({
		templateId: "codex",
		origin,
		trustSha256,
		answers: baselineAnswers(now),
		peers: ["127.0.0.1", "::1"].map((address) => ({
			address,
			leafSha256: leafSha(address),
			verifiedAt: now - 1_000,
			expiresAt: now + 3_600_000,
		})),
	});
	function handoff(
		submit: P3PreflightHandoffV1["submit"],
		patch: (
			value: Omit<P3PreflightHandoffV1, "signature" | "submit">,
		) => void = () => {},
		hostNonce = "nonce-1",
	): P3PreflightHandoffV1 {
		const now = Date.now();
		const value = {
			v: 1 as const,
			purpose: "p3-5810-submit" as const,
			binding: {
				approvalRef: randomUUID(),
				approvalSha256: "a".repeat(64),
				runId: "123",
				runAttempt: 1,
				executorSha: "b".repeat(40),
				appSha: "c".repeat(40),
				packageSha256: "d".repeat(64),
				evidenceSha256: "e".repeat(64),
				pendingAt: now - 1_000,
				measureId: "measure-1",
				template: {
					templateId: "codex",
					driver: "codex",
					transport: null,
					protocol: "openai-responses-v1",
					configurationRevision: "rev-1",
					runtimeConfigVersion: "config-1",
					modelId: "model-1",
					modelOptionId: "option-1",
					reasoningLevel: "medium",
				},
				imageDigest: `sha256:${"f".repeat(64)}`,
				podUid: "pod-1",
				containerId: "container-1",
				hostNonce,
				policyUid: "policy-1",
				rulesSha256: "1".repeat(64),
				executionId: submit.businessRequest.executionId,
				grantId: "grant-1",
				authorizationRecordId: "authorization-1",
				requestDigest: "2".repeat(64),
				deadline: now + 600_000,
			},
			baseline: target(now),
			observed: target(now),
		};
		patch(value);
		const signature = sign(
			null,
			p3PreflightHandoffSigningBytesV1({
				...value,
				submit,
				signature: "x".repeat(86),
			}),
			batch.privateKey,
		).toString("base64url");
		return { ...value, submit, signature };
	}
	let writerDecision: "allow" | "deny" = "allow";
	/** Synthetic writer: signs a result for exactly the request it receives. */
	async function writer(
		request: P3PreflightCheckRequestV1,
	): Promise<P3PreflightCheckResultV1> {
		const checkedAt = Date.now();
		const unsigned = {
			v: 1 as const,
			purpose: "p3-5810-result" as const,
			checkSha256: p3PreflightCheckSha256V1(request),
			headSha: "3".repeat(40),
			checkedAt,
			expiresAt: Math.min(request.deadline, checkedAt + 900),
			decision: writerDecision,
		};
		const signature = sign(
			null,
			p3PreflightResultSigningBytesV1({
				...unsigned,
				signature: "x".repeat(86),
			}),
			batch.privateKey,
		).toString("base64url");
		return { ...unsigned, signature };
	}
	/** Synthetic ordering authority. Production supplies none and refuses W. */
	const authority = { revoked: false, commits: 0 };
	const ordering: P3WriteOrderingV1 = {
		commit(_key, write) {
			if (authority.revoked) return false;
			authority.commits++;
			write();
			return true;
		},
	};
	return {
		certs,
		dns,
		get dnsQueries() {
			return dnsQueries;
		},
		resolver,
		port,
		origin,
		batch,
		presented,
		observations,
		trustRoots: [certs.ca.cert],
		otherTrustRoots: [certs.otherCa.cert],
		derSha256,
		handoff,
		handoffSha256: p3PreflightHandoffSha256V1,
		writer,
		setWriterDecision(value: "allow" | "deny") {
			writerDecision = value;
		},
		ordering,
		authority,
		setResponder(handler: Handler) {
			respond = handler;
		},
		setOnSecure(handler: (address: string) => void) {
			onSecure = handler;
		},
		setOnDnsQuery(handler: () => void) {
			onDnsQuery = handler;
		},
		totals() {
			let connections = 0;
			let requests = 0;
			let authorizationHeaders = 0;
			let bodyBytes = 0;
			for (const value of observations.values()) {
				connections += value.connections;
				requests += value.requests;
				authorizationHeaders += value.authorizationHeaders;
				bodyBytes += value.bodyBytes;
			}
			return { connections, requests, authorizationHeaders, bodyBytes };
		},
		/** Bytes that arrived on connections from an earlier case. */
		get staleBytes() {
			return stale;
		},
		reset() {
			epoch++;
			for (const raw of accepted) raw.destroy();
			accepted.clear();
			for (const value of observations.values()) {
				value.connections = 0;
				value.requests = 0;
				value.authorizationHeaders = 0;
				value.bodyBytes = 0;
				value.rawBytes = 0;
				value.paths = [];
			}
			dns.A = { addresses: [{ ip: "127.0.0.1", ttl: 300 }] };
			dns.AAAA = { addresses: [{ ip: "::1", ttl: 300 }] };
			presented["127.0.0.1"] = certs.leaf4;
			presented["::1"] = certs.leaf6;
			writerDecision = "allow";
			authority.revoked = false;
			authority.commits = 0;
			onSecure = () => {};
			onDnsQuery = () => {};
			respond = (_path, socket) => {
				socket.end(
					"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n" +
						"5\r\nhello\r\n0\r\n\r\n",
				);
			};
		},
		async close() {
			udp.close();
			await Promise.all(
				servers.map(
					(server) => new Promise((resolve) => server.close(resolve)),
				),
			);
			await rm(root, { recursive: true, force: true });
		},
	};
}
