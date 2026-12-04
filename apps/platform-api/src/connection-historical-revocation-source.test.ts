import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import { join } from "node:path";
import { connectionRegistrationKeyHashV1 } from "@agent-infra/contracts/runtime/connection-install-node";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { runtimeTlsFixture } from "../../../tests/runtime-tls-fixture.js";
import {
	createConnectionHistoricalRevocationSourceV1,
	historicalRevocationEp1060ContractV1,
} from "./connection-historical-revocation-source.js";

const key = "original-key";
const registrationKeyHash = connectionRegistrationKeyHashV1(key);
const fixtureCredential = "conn_consumer_fixture_only";
const binding = {
	clientName: "Fixture",
	redirectUri: "https://platform.example.test/callback",
	resource: "https://connection.example.test/mcp",
	scope: "mcp",
	source: { ref: "manual-association", revision: "1" },
	configFingerprint: "a".repeat(64),
} as const;
const record = {
	...binding,
	registrationKey: key,
	consumerId: "consumer-original",
	clientId: "client-original",
	instanceId: "instance-original",
	principalId: null,
	status: "REVOKED",
	clientStatus: "REVOKED",
	instanceStatus: "REVOKED",
	createdAt: "2026-01-01T00:00:00.000Z",
};
const path = "/connection/v1/agents/connection-original/oauth-clients";
const requests: unknown[] = [];
let respond: (request: IncomingMessage, response: ServerResponse) => void;
function reply(response: ServerResponse, receipt: unknown) {
	response.writeHead(200, { "Content-Type": "application/json" });
	response.end(JSON.stringify(receipt));
}
function known(registration: unknown = record) {
	return { registrationVersion: 1, outcome: "KNOWN", registration };
}
let tls: Awaited<ReturnType<typeof runtimeTlsFixture>>;
let server: Server;
let origin: string;
let credentialFile: string;

beforeAll(async () => {
	tls = await runtimeTlsFixture();
	credentialFile = join(tls.directory, "agent-service");
	await writeFile(credentialFile, fixtureCredential, { mode: 0o600 });
	server = createServer(tls, (request, response) => {
		requests.push([request.method, request.url, request.headers.authorization]);
		respond(request, response);
	}).listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("missing test listener");
	origin = `https://localhost:${address.port}`;
});

beforeEach(() => {
	requests.length = 0;
	respond = (_request, response) => reply(response, known());
});
afterAll(async () => {
	if (server)
		await new Promise<void>((resolve) => server.close(() => resolve()));
	await tls?.cleanup();
});

function options() {
	return {
		publicOrigin: origin,
		approvedContract: historicalRevocationEp1060ContractV1,
		ca: tls.ca,
		credentials: [
			{
				connectionAgentId: "connection-original",
				consumerId: "consumer-original",
				file: credentialFile,
			},
		],
	};
}

function input() {
	return {
		sourceReference: `ep1060:${registrationKeyHash}`,
		target: {
			connectionAgentId: "connection-original",
			consumerId: record.consumerId,
			clientId: record.clientId,
			instanceId: record.instanceId,
			registrationKeyHash,
			registrationKey: key,
			registration: {
				...binding,
				endpoint: origin + path,
				registrationKeyHash,
			},
		},
	};
}

it("reads the original registration through authenticated TLS and returns only non-secret evidence", async () => {
	const read = createConnectionHistoricalRevocationSourceV1(options());
	const { sourceReference, target } = input();
	expect(await read?.({ sourceReference, target })).toEqual({
		sourceReference,
		sourceContract: historicalRevocationEp1060ContractV1,
		observedAt: expect.any(String),
		connectionAgentId: target.connectionAgentId,
		registrationKeyHash,
		consumerId: record.consumerId,
		clientId: record.clientId,
		instanceId: record.instanceId,
		registrationState: "revoked",
		clientState: "revoked",
		instanceState: "revoked",
		uniqueRegistrationBinding: true,
	});
	expect(requests).toEqual([
		["GET", `${path}/${key}`, `Bearer ${fixtureCredential}`],
	]);
});

it("uses a single original key under the already verified Consumer when the registration response was lost", async () => {
	const read = createConnectionHistoricalRevocationSourceV1(options());
	const { sourceReference, target } = input();
	expect(
		await read?.({
			sourceReference,
			target: { ...target, clientId: null, instanceId: null },
		}),
	).toMatchObject({
		consumerId: record.consumerId,
		clientId: record.clientId,
		instanceId: record.instanceId,
	});
	expect(requests).toHaveLength(1);
});

it("refuses an unapproved contract, ambiguous credential files and non-HTTPS origins", () => {
	expect(
		createConnectionHistoricalRevocationSourceV1({
			...options(),
			approvedContract: "other",
		}),
	).toBeUndefined();
	expect(
		createConnectionHistoricalRevocationSourceV1({
			...options(),
			publicOrigin: "http://localhost",
		}),
	).toBeUndefined();
	const [original] = options().credentials;
	if (!original) throw new Error("credential fixture missing");
	expect(
		createConnectionHistoricalRevocationSourceV1({
			...options(),
			credentials: [original, { ...original, consumerId: "other-consumer" }],
		}),
	).toBeUndefined();
});

it("refuses a cross-registration reference, mismatched original key, endpoint or unproven Consumer before networking", async () => {
	const read = createConnectionHistoricalRevocationSourceV1(options());
	const { sourceReference, target } = input();
	for (const candidate of [
		{ sourceReference: `ep1060:${"0".repeat(64)}`, target },
		{ sourceReference, target: { ...target, registrationKey: "other-key" } },
		{
			sourceReference,
			target: {
				...target,
				registration: { ...target.registration, endpoint: `${origin}/wrong` },
			},
		},
		{
			sourceReference,
			target: { ...target, connectionAgentId: "connection-other" },
		},
		{ sourceReference, target: { ...target, consumerId: null } },
		{ sourceReference, target: { ...target, consumerId: "consumer-other" } },
	])
		expect(await read?.(candidate)).toBeNull();
	expect(requests).toEqual([]);
});

it.each([
	[
		"unknown",
		{ registrationVersion: 1, outcome: "UNKNOWN", registration: null },
	],
	["other contract version", { ...known(), registrationVersion: 2 }],
	["active", known({ ...record, status: "ACTIVE" })],
	[
		"only client revoked",
		known({ ...record, status: "ACTIVE", instanceStatus: "ACTIVE" }),
	],
	["active instance", known({ ...record, instanceStatus: "ACTIVE" })],
	["active client", known({ ...record, clientStatus: "ACTIVE" })],
	["missing status", known({ ...record, instanceStatus: undefined })],
	["other key", known({ ...record, registrationKey: "different-original" })],
	["other Consumer", known({ ...record, consumerId: "other-consumer" })],
	["other client", known({ ...record, clientId: "other-client" })],
	["other instance", known({ ...record, instanceId: "other-instance" })],
	[
		"other source",
		known({ ...record, source: { ...record.source, revision: "2" } }),
	],
	[
		"other fingerprint",
		known({ ...record, configFingerprint: "f".repeat(64) }),
	],
	[
		"secret field",
		known({ ...record, unexpectedCredential: fixtureCredential }),
	],
])("leaves revocation unresolved for %s", async (_name, receipt) => {
	respond = (_request, response) => reply(response, receipt);
	const read = createConnectionHistoricalRevocationSourceV1(options());
	expect(await read?.(input())).toBeNull();
	expect(requests).toHaveLength(1);
});

it("does not send a credential on untrusted TLS or hostname mismatch", async () => {
	const { ca: _ca, ...untrusted } = options();
	expect(
		await createConnectionHistoricalRevocationSourceV1(untrusted)?.(input()),
	).toBeNull();

	const wrongHost = origin.replace("localhost", "127.0.0.1");
	const request = input();
	request.target.registration.endpoint = wrongHost + path;
	expect(
		await createConnectionHistoricalRevocationSourceV1({
			...options(),
			publicOrigin: wrongHost,
		})?.(request),
	).toBeNull();
	expect(requests).toEqual([]);
});

it.each([401, 302])(
	"rejects HTTP %d without exposing the response or sending another request",
	async (status) => {
		respond = (_request, response) => {
			response.writeHead(status, {
				Location: "/unexpected",
				"Content-Type": "application/json",
			});
			response.end(JSON.stringify({ diagnostic: fixtureCredential }));
		};
		expect(
			await createConnectionHistoricalRevocationSourceV1(options())?.(input()),
		).toBeNull();
		expect(requests).toHaveLength(1);
	},
);

it("leaves an absent or non-private credential unavailable before networking", async () => {
	const nonPrivateFile = `${credentialFile}-non-private`;
	await writeFile(nonPrivateFile, fixtureCredential, { mode: 0o644 });
	for (const file of [`${credentialFile}-missing`, nonPrivateFile]) {
		const read = createConnectionHistoricalRevocationSourceV1({
			...options(),
			credentials: [
				{
					connectionAgentId: "connection-original",
					consumerId: "consumer-original",
					file,
				},
			],
		});
		expect(await read?.(input())).toBeNull();
	}
	expect(requests).toEqual([]);
});

it("rejects a streamed response past the byte limit", async () => {
	respond = (_request, response) => {
		response.writeHead(200, { "Content-Type": "application/json" });
		response.write(" ".repeat(16_384));
		response.write(" ".repeat(16_384));
		response.end(JSON.stringify(known()));
	};
	expect(
		await createConnectionHistoricalRevocationSourceV1(options())?.(input()),
	).toBeNull();
});

it("cancels a GET during the response without waiting for a full body", async () => {
	const controller = new AbortController();
	respond = (_request, response) => {
		response.writeHead(200, { "Content-Type": "application/json" });
		response.write("{");
		controller.abort(new Error("fixture cancellation"));
	};
	expect(
		await createConnectionHistoricalRevocationSourceV1(options())?.({
			...input(),
			signal: controller.signal,
		}),
	).toBeNull();
	expect(requests).toHaveLength(1);
});
