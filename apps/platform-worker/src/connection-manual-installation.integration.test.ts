import {
	createHash,
	generateKeyPairSync,
	randomBytes,
	randomUUID,
} from "node:crypto";
import { once } from "node:events";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { request as httpsRequest, type Server } from "node:https";
import { createServer as createNetServer, type LookupFunction } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectionSystemAccessFingerprintV1 } from "@agent-infra/contracts/connection-consumer-profile";
import {
	type ConnectionInstallCommandResponseV1,
	type ConnectionInstallReadbackRequestV1,
	connectionHostDeploymentIdentityV1,
} from "@agent-infra/contracts/runtime";
import {
	installedPaseoStdioModelBindingV1,
	paseoStdioCandidateIdentityV1,
} from "@agent-infra/model-catalog";
import {
	connectionServiceCredentialFingerprintV1,
	connectionServiceCredentialSecretInputV1,
	createConnectionInstallationAuthorizationV1,
	planConnectionConsumerRegistrationV1,
} from "@agent-infra/platform-core";
import {
	PostgresAgentConnectionAssociationStoreV1,
	PostgresConnectionInstallationAuthorizationTransactionV1,
	PostgresConnectionManualInstallationStoreV1,
	PostgresConnectionPrincipalPinAdministrationV1,
	resolveConnectionManualInstallationDeploymentV1,
} from "@agent-infra/platform-store";
import { createSecretEncryptorV1 } from "@agent-infra/secret-store";
import * as secretWorker from "@agent-infra/secret-store/worker";
import postgres from "postgres";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { migratePlatformDatabase } from "../../../packages/platform-store/src/migrate.js";
import {
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "../../../packages/platform-store/src/postgres-test.js";
import { seedSessionSandboxFixture } from "../../../packages/platform-store/src/session-sandbox.fixture.js";
import { runtimeTlsFixture } from "../../../tests/runtime-tls-fixture.js";
import { createConnectionInstallReadbackClientV1 } from "../../agent-runtime-host/src/connection-install-readback-client.js";
import {
	type ConnectionInstallReceiverAssemblyV1,
	codexDynamicConnectionClientForReaderV1,
	prepareConnectionInstallReceiverV1,
	startConnectionInstallReceiverServerV1,
} from "../../agent-runtime-host/src/connection-install-receiver.js";
import { readProtectedRuntimeOAuthPublication } from "../../agent-runtime-host/src/runtime-oauth-publication.js";
import * as installHost from "./connection-install-host-client.js";
import {
	createConnectionInstallReadbackServerV1,
	sessionSandboxConnectionInstallTokenV1,
} from "./connection-install-readback-server.js";
import {
	assembleConnectionManualInstallationWorkerV1,
	connectionManualInstallationBootstrapV1,
	connectionManualInstallationCandidateDecisionV1,
} from "./connection-manual-installation-deployment.js";
import { createConnectionManualInstallationDrainV1 } from "./connection-manual-installation-drain.js";

// Real TLS, Postgres, keyring and private files; Linux process protection is
// acceptance-only and is exercised by the Host's own image tests.
vi.mock("../../agent-runtime-host/src/standard-mcp-protection.js", () => ({
	assertStandardMcpProcessProtection: () => {},
	assertStandardMcpOriginalSessionV1: () => {},
}));

import { workloadDesiredFixture } from "./kubernetes.fixture.js";
import { previewCandidateAdoptionFixtureV1 } from "./preview-candidate-adoption.fixture.js";
import { createWorkerCandidateDecisionHoldV1 } from "./preview-candidate-adoption.js";
import {
	sessionSandboxModelProjectionFixture,
	sessionSandboxTemplateBindingFixture,
} from "./test-support/session-sandbox-v4.js";

const p3Namespace = "agent-infra-preview-p3";
const namespace = "fixture-sandboxes";
const workerService = `platform-worker-connection-install.${namespace}.svc`;
const lookup: LookupFunction = (_host, options, done) => {
	if (typeof options === "object" && options?.all)
		(done as (e: null, a: { address: string; family: number }[]) => void)(
			null,
			[{ address: "127.0.0.1", family: 4 }],
		);
	else done(null, "127.0.0.1", 4);
};
const system = {
	schemaVersion: 1 as const,
	publicOrigin: "https://connection.test",
	mcpPath: "/mcp",
	audience: "mcp",
	egressProfile: { ref: "egress", revision: "r1" },
	issuer: "https://connection.test/",
	oauthCallbackUrl: "https://platform.test/connection/callback",
};
const approval = {
	schemaVersion: 1 as const,
	configFingerprint: connectionSystemAccessFingerprintV1(system),
	egressEnforced: true as const,
	source: { ref: "platform-deployment", revision: "r1" },
};
/** §13.5.1 exception approval bound to the same system access and approval source. */
const dynamic = {
	schemaVersion: 1 as const,
	principalMapping: {
		schemaVersion: 1 as const,
		kind: "consistency-exception-v1" as const,
		policy: { ref: "consistency-exception-v1", revision: "r1" },
		notAfter: "2099-01-01T00:00:00Z",
		maximumPinnedPrincipals: 2,
		verificationWindowHours: 24,
		connectionRelease: "agora-connector-2019ca07",
		systemAccessFingerprint: connectionSystemAccessFingerprintV1(system),
		approvalSource: approval.source,
	},
	readbackContract: { ref: "connection-ep-1060-read", revision: "1" },
	publicationContract: { ref: "connection-mcp-publication", revision: "1" },
};
const policy = {
	systemAccess: system,
	approval,
	clientName: "Agent Infra",
	dynamic,
	// The server-resolved set: no Principal confirmed outside the exception.
	confirmedPrincipals: [],
};
const directory = {
	resolveUser: async (userId: string) => ({
		schemaVersion: 1 as const,
		userId,
		accountStatus: "active" as const,
		organizationIds: ["eng"],
		authorizationRevision: "identity-r1",
	}),
};
/** Synthetic Consumer service credential; it may appear only on the Connection request. */
const credential = `conn_consumer_${randomBytes(24).toString("base64url")}`;
/** #4199 AC-3: agent-b's own synthetic Consumer service credential. */
const credentialB = `conn_consumer_${randomBytes(24).toString("base64url")}`;
/** Each service credential authenticates its own Connection Consumer. */
const consumers = new Map([
	[`Bearer ${credential}`, "consumer-internal-a"],
	[`Bearer ${credentialB}`, "consumer-internal-b"],
]);
const deploymentServiceToken = randomBytes(32).toString("base64url");
const grant = generateKeyPairSync("ed25519");
const signing = {
	issuer: "platform-worker",
	workerId: "worker-a",
	keyId: "grant-key-1",
	privateKey: grant.privateKey,
};
const rsa = generateKeyPairSync("rsa", { modulusLength: 3072 });
const rsaPublic = rsa.publicKey.export({ format: "der", type: "spki" });
const rsaPrivate = rsa.privateKey.export({ format: "der", type: "pkcs8" });
const encryptor = createSecretEncryptorV1({
	encryptionKeys: {
		schemaVersion: 1,
		activeWrappingKeyVersion: "key-1",
		keys: [
			{
				schemaVersion: 1,
				keyVersion: "key-1",
				wrappingAlgorithmVersion: "rsa-oaep-sha256:v1",
				publicKeySpkiDerBase64: rsaPublic.toString("base64"),
				publicKeyFingerprint: createHash("sha256")
					.update(rsaPublic)
					.digest("hex"),
				rsaModulusBits: 3072,
				status: "active",
			},
		],
	},
});
const keyring = {
	keys: [
		{
			keyVersion: "key-1",
			privateKeyPkcs8DerBase64: rsaPrivate.toString("base64"),
		},
	],
};
const decryptor = secretWorker.createWorkloadSecretKeyringDecryptorV1(keyring);

/** Local Connection EP-1060 fake: records every request; never a live network. */
const connection = {
	requests: [] as {
		method: string;
		path: string;
		key?: string;
		bearer?: string;
	}[],
	receipts: new Map<string, Record<string, unknown>>(),
	losePost: false,
	loseGet: false,
	loseDelete: false,
	/** Codes the fake token endpoint accepts exactly once (PKCE checked by S256). */
	codes: new Map<string, string>(),
};
async function connectionFetch(
	input: string | URL | Request,
	init?: RequestInit,
) {
	const url = new URL(String(input));
	const headers = new Headers(init?.headers);
	const method = init?.method ?? "GET";
	if (method === "POST" && url.pathname === "/oauth/token") {
		const form = new URLSearchParams(String(init?.body));
		connection.requests.push({ method, path: url.pathname });
		const challenge = connection.codes.get(form.get("code") ?? "");
		connection.codes.delete(form.get("code") ?? "");
		if (
			form.get("grant_type") !== "authorization_code" ||
			!challenge ||
			createHash("sha256")
				.update(form.get("code_verifier") ?? "")
				.digest("base64url") !== challenge
		)
			return Response.json({ error: "invalid_grant" }, { status: 400 });
		return Response.json({
			access_token: `synthetic-access-${randomBytes(16).toString("hex")}`,
			token_type: "Bearer",
			expires_in: 3600,
		});
	}
	const key = headers.get("idempotency-key") ?? undefined;
	connection.requests.push({
		method,
		path: url.pathname,
		...(key ? { key } : {}),
		bearer: headers.get("authorization") ?? "",
	});
	const consumerId = consumers.get(headers.get("authorization") ?? "");
	if (!consumerId) return new Response(null, { status: 401 });
	if (method === "POST" && key) {
		const body = JSON.parse(String(init?.body));
		const receipt = {
			registrationKey: key,
			clientId: `client-${randomBytes(6).toString("hex")}`,
			clientName: body.clientName,
			clientStatus: "ACTIVE",
			configFingerprint: body.configFingerprint,
			consumerId,
			createdAt: new Date().toISOString(),
			instanceId: `instance-${randomBytes(6).toString("hex")}`,
			instanceStatus: "ACTIVE",
			principalId: null,
			redirectUri: body.redirectUri,
			resource: body.resource,
			scope: body.scope,
			source: body.source,
			status: "ACTIVE",
		};
		connection.receipts.set(key, receipt);
		if (connection.losePost) throw new TypeError("connection reset");
		return Response.json({
			registrationVersion: 1,
			outcome: "KNOWN",
			registration: receipt,
		});
	}
	const registrationKey = decodeURIComponent(
		url.pathname.split("/").at(-1) ?? "",
	);
	const known = connection.receipts.get(registrationKey);
	if (method === "GET" && connection.loseGet)
		throw new TypeError("connection reset");
	if (method === "GET")
		return Response.json(
			known
				? { registrationVersion: 1, outcome: "KNOWN", registration: known }
				: { registrationVersion: 1, outcome: "UNKNOWN", registration: null },
		);
	if (method === "DELETE" && known) {
		await deleteHook?.();
		const revoked = {
			...known,
			status: "REVOKED",
			clientStatus: "REVOKED",
			instanceStatus: "REVOKED",
		};
		connection.receipts.set(registrationKey, revoked);
		// Connection revoked it, but its answer never reaches the Host.
		if (connection.loseDelete) throw new TypeError("connection reset");
		return Response.json({
			registrationVersion: 1,
			outcome: "KNOWN",
			registration: revoked,
		});
	}
	return new Response(null, { status: 405 });
}

let database: PostgresTestDatabase;
let client: ReturnType<typeof postgres>;
let installations: PostgresConnectionInstallationAuthorizationTransactionV1;
let manual: PostgresConnectionManualInstallationStoreV1;
let associations: PostgresAgentConnectionAssociationStoreV1;
let use: ReturnType<typeof createConnectionInstallationAuthorizationV1>;
let hostTls: Awaited<ReturnType<typeof runtimeTlsFixture>>;
let workerTls: Awaited<ReturnType<typeof runtimeTlsFixture>>;
let readbackServer: ReturnType<typeof createConnectionInstallReadbackServerV1>;
let hostServer: Server | undefined;
let receiver: ConnectionInstallReceiverAssemblyV1 | undefined;
let dataDirectory: string;
/** Starts the Host receiver on the same port and private data directory. */
let startHost: () => Promise<void>;
let hostClockOffset = 0;
let hostOrigin: string;
let callbackAuth: string;
/** The Worker's readback origin the Session Hosts call back. */
let workerOrigin: string;
let drain: ReturnType<typeof createConnectionManualInstallationDrainV1>;
let sandboxId: string;
type HostReference = {
	agentId: string;
	conversationId: string;
	executionId: string;
	sessionGeneration: number;
};
let readbackHook:
	| ((request: ConnectionInstallReadbackRequestV1) => Promise<void>)
	| undefined;
const readbacks: string[] = [];
let loseSupply: "before_host" | "after_host" | undefined;
/** §13.5.6 deployment-approved dynamic publication contract given to the Host. */
let hostDynamicPublication:
	| Parameters<
			typeof prepareConnectionInstallReceiverV1
	  >[0]["dynamicPublication"]
	| undefined;
/** Runs when the fake Connection receives a DELETE, before it answers. */
let deleteHook: (() => Promise<void>) | undefined;
/** The Host exchanged, but its answer never reaches the Worker. */
let loseExchange = false;
let supplyCalls = 0;
let decryptCalls = 0;

async function freePort() {
	const server = createNetServer();
	// The receiver listens on every interface, so reserve the port the same way.
	server.listen(0);
	await once(server, "listening");
	const address = server.address();
	server.close();
	await once(server, "close");
	if (!address || typeof address === "string") throw new Error("port");
	return address.port;
}

async function seedAgent(agentId: string) {
	await client`insert into platform.agents(id,authorization_revision) values (${agentId},'agent-r1')`;
	await client`insert into platform.agent_applications(id,agent_id,applicant_id,name,description,status,trace_id,request_id,submitted_at,management_revision,approval_revision,service_availability,desired_state,workload_revision,fence) values (${`application-${agentId}`},${agentId},'owner','Agent','test','available','trace','request',now(),1,1,'ready','running',1,1)`;
	await client`insert into platform.agent_owners(agent_id,owner_id,created_at) values (${agentId},'owner',now())`;
}

async function seedExecution(
	user: string,
	suffix: string,
	worker: string,
	agentId = "agent-a",
) {
	await client`insert into platform.relay_key_subjects(purpose,subject_id,last_version,current_version) values ('personal',${user},1,1) on conflict do nothing`;
	await client`insert into platform.relay_key_versions(purpose,subject_id,key_version,key_id,ciphertext) values ('personal',${user},1,${`key-${user}`},${client.json({ purpose: "personal", subjectId: user, keyId: `key-${user}`, keyVersion: 1 })}) on conflict do nothing`;
	await client`insert into platform.agent_availability(agent_id,target_type,target_id) values (${agentId},'user',${user}) on conflict do nothing`;
	await client`insert into platform.conversations(id,agent_id,actor_id,channel_id,status,session_generation,authorization_revision,host_session_ref) values (${`conversation-${suffix}`},${agentId},${user},'web','active',1,'agent-r1',${`host-${suffix}`})`;
	await client`insert into platform.conversation_executions(execution_id,conversation_id,agent_id,actor_id,channel_id,turn_id,status,session_generation,authorization_revision,created_at,runtime_submit_protocol,original_operation_digest,original_submit_host_session_ref,execution_source,relay_key_purpose,relay_key_subject_id,relay_key_id,relay_key_version,delivery_fence) values (${`execution-${suffix}`},${`conversation-${suffix}`},${agentId},${user},'web',${`turn-${suffix}`},'processing',1,'agent-r1',now(),'v4',${"a".repeat(43)},${`host-${suffix}`},'web','personal',${user},${`key-${user}`},1,3)`;
	await client`insert into platform.task_authorization_records(id,execution_id,boundary) values (${`task-${suffix}`},${`execution-${suffix}`},${client.json({ schemaVersion: 1, principal: { kind: "user", id: user }, agentId, channelId: "web", identityRevision: "identity-r1", agentAuthorizationRevision: "agent-r1", accessSources: [{ kind: "user", userId: user }] })})`;
	await seedSessionSandboxFixture(client, `conversation-${suffix}`);
	// A live claim carries the same delivery fence on the outbox item and the Execution.
	await client`insert into platform.outbox_items(id,scope_type,scope_id,operation,payload,status,lease_owner,lease_expires_at,delivery_fence,trace_id) values (${`item-${suffix}`},'conversation',${`conversation-${suffix}`},'conversation.turn.submit.v1',${client.json({ executionId: `execution-${suffix}` })},'processing',${worker},now()+interval '1 hour',3,'trace')`;
}

async function associate(
	revision: number,
	agentId = "agent-a",
	secret = credential,
) {
	await client`insert into platform.connection_association_generations(agent_id,last_revision) values (${agentId},${revision}) on conflict (agent_id) do update set last_revision=excluded.last_revision`;
	await client`delete from platform.connection_manual_associations where agent_id=${agentId}`;
	const ciphertext = encryptor.encrypt(
		connectionServiceCredentialSecretInputV1(
			{ agentId, ownerId: "owner", associationRevision: revision },
			secret,
			new Date().toISOString(),
		),
	);
	await client`insert into platform.connection_manual_associations(agent_id,connection_agent_id,credential_fingerprint,association_revision,owner_id,credential_ciphertext,verified_at) values (${agentId},${`connection-${agentId}`},${connectionServiceCredentialFingerprintV1(secret)},${revision},'owner',${client.json(ciphertext as never)},now())`;
}

async function writePrivate(directory: string, name: string, value: string) {
	await writeFile(join(directory, name), value, { mode: 0o600 });
}

beforeAll(async () => {
	database = await startPostgresTestDatabase("4206-manual-install-e2e");
	client = postgres(database.databaseUrl, { onnotice: () => {} });
	await migratePlatformDatabase({ databaseUrl: database.databaseUrl });
	await seedAgent("agent-a");
	await seedExecution("alice", "a", "worker-a");
	await seedExecution("bob", "bob", "worker-b");
	// #4199 AC-3: a second user on a second Agent, held by the same Worker.
	await seedAgent("agent-b");
	await seedExecution("bob", "pb", "worker-a", "agent-b");
	const [allocation] =
		await client`select sandbox_id from platform.session_sandbox_allocations where conversation_id='conversation-a'`;
	sandboxId = allocation?.sandbox_id as string;
	installations = new PostgresConnectionInstallationAuthorizationTransactionV1({
		databaseUrl: database.databaseUrl,
		directory,
		manualInstallation: policy,
	});
	manual = new PostgresConnectionManualInstallationStoreV1({
		databaseUrl: database.databaseUrl,
		directory,
		policy,
	});
	associations = new PostgresAgentConnectionAssociationStoreV1({
		databaseUrl: database.databaseUrl,
	});
	use = createConnectionInstallationAuthorizationV1({ store: installations });

	hostTls = await runtimeTlsFixture({
		dnsNames: [`sandbox-${sandboxId}.${namespace}.svc`],
	});
	workerTls = await runtimeTlsFixture({ dnsNames: [workerService] });
	const deploymentIdentity = connectionHostDeploymentIdentityV1({
		namespace,
		workerId: "worker-a",
	});
	readbackServer = createConnectionInstallReadbackServerV1({
		key: workerTls.key,
		cert: workerTls.cert,
		port: 0,
		host: "127.0.0.1",
		deploymentServiceToken,
		namespace,
		deploymentIdentity,
		readback: async (request) => {
			readbacks.push(
				`${request.purpose}:${request.command?.command ?? "supply"}`,
			);
			await readbackHook?.(request);
			return manual.readback(request);
		},
	});
	const workerPort = await readbackServer.listen();
	workerOrigin = `https://${workerService}:${workerPort}/`;
	const hostPort = await freePort();
	hostOrigin = `https://sandbox-${sandboxId}.${namespace}.svc:${hostPort}/`;

	dataDirectory = await realpath(
		await mkdtemp(join(tmpdir(), "manual-install-host-")),
	);
	let path = dataDirectory;
	for (const part of [
		"codex-driver.json.native",
		"conversations",
		"standard-mcp-oauth",
		"tls",
	]) {
		path = join(path, part);
		await mkdir(path, { mode: 0o700 });
	}
	const installToken = sessionSandboxConnectionInstallTokenV1(
		deploymentServiceToken,
		namespace,
		sandboxId,
	);
	await writePrivate(path, "server.crt", hostTls.cert);
	await writePrivate(path, "server.key", hostTls.key);
	callbackAuth = randomBytes(32).toString("base64url");
	await writePrivate(path, "callback.auth", callbackAuth);
	await writePrivate(path, "install.auth", installToken);
	await writePrivate(path, "worker-ca.crt", workerTls.ca);
	const [pod] =
		await client`select resource_observation from platform.session_sandbox_allocations where sandbox_id=${sandboxId}`;
	const podUid = (
		(pod as { resource_observation: unknown }).resource_observation as {
			resources: { kind: string; uid: string }[];
		}
	).resources.find((resource) => resource.kind === "Pod")?.uid as string;
	startHost = async () => {
		receiver = await prepareConnectionInstallReceiverV1({
			now: () => Date.now() + hostClockOffset,
			environment: {
				AGENT_INFRA_RUNTIME_CONNECTION_INSTALL_RECEIVER: "v1",
				AGENT_INFRA_RUNTIME_CONNECTION_INSTALL_ORIGIN: `https://sandbox-${sandboxId}.${namespace}.svc:${hostPort}/`,
				AGENT_INFRA_RUNTIME_CONNECTION_INSTALL_WORKER_ORIGIN: `https://${workerService}:${workerPort}/`,
				AGENT_INFRA_RUNTIME_CONNECTION_INSTALL_SYSTEM_ACCESS:
					JSON.stringify(system),
				AGENT_INFRA_RUNTIME_CONNECTION_INSTALL_SYSTEM_ACCESS_APPROVAL:
					JSON.stringify(approval),
				AGENT_INFRA_RUNTIME_CONNECTION_INSTALL_CLIENT_NAME: "Agent Infra",
				AGENT_INFRA_RUNTIME_NAMESPACE: namespace,
				AGENT_INFRA_RUNTIME_POD_NAME: `sandbox-${sandboxId}`,
				AGENT_INFRA_RUNTIME_POD_UID: podUid,
				AGENT_INFRA_RUNTIME_RESOURCE_FENCE: "1",
				AGENT_INFRA_RUNTIME_SANDBOX_ID: sandboxId,
				AGENT_INFRA_RUNTIME_SESSION_GENERATION: "1",
				PORT: "3003",
			},
			dataDirectory,
			agentId: "agent-a",
			workerId: "worker-a",
			key: grant.publicKey,
			keyId: signing.keyId,
			issuer: signing.issuer,
			serviceToken: randomBytes(32).toString("base64url"),
			// The Host journal holds alice's original Execution on host-a.
			store: {
				resolveOriginalExecutionBinding: async (reference: HostReference) => {
					if (
						!["execution-a", "execution-next"].includes(reference.executionId)
					)
						throw new Error("denied");
					return {
						principal: { kind: "user", id: "alice" },
						scope: {
							agentId: reference.agentId,
							conversationId: reference.conversationId,
							sessionGeneration: reference.sessionGeneration,
							executionId: reference.executionId,
						},
					};
				},
				assertOriginalExecutionBindingCurrent: (reference: HostReference) => {
					if (
						!["execution-a", "execution-next"].includes(reference.executionId)
					)
						throw new Error("denied");
				},
				resolveOriginalExecutionHostSessionRef: async (
					reference: HostReference,
				) => {
					if (
						!["execution-a", "execution-next"].includes(reference.executionId)
					)
						throw new Error("denied");
					return "host-a";
				},
				resolveInstallationSessionBinding: async (reference: HostReference) => {
					if (
						!["execution-a", "execution-next"].includes(reference.executionId)
					)
						throw new Error("denied");
					return {
						principal: { kind: "user", id: "alice" },
						scope: {
							agentId: reference.agentId,
							conversationId: reference.conversationId,
							sessionGeneration: reference.sessionGeneration,
							executionId: reference.executionId,
						},
					};
				},
				assertInstallationSessionBindingCurrent: (reference: HostReference) => {
					if (
						!["execution-a", "execution-next"].includes(reference.executionId)
					)
						throw new Error("denied");
				},
				resolveInstallationSessionHostRef: async (reference: HostReference) => {
					if (
						!["execution-a", "execution-next"].includes(reference.executionId)
					)
						throw new Error("denied");
					return "host-a";
				},
			} as never,
			fetch: connectionFetch as never,
			...(hostDynamicPublication
				? { dynamicPublication: hostDynamicPublication }
				: {}),
			readback: createConnectionInstallReadbackClientV1({
				origin: `https://${workerService}:${workerPort}/`,
				ca: workerTls.ca,
				installToken,
				lookup,
			}),
		});
		if (receiver?.status !== "available")
			throw new Error("receiver unavailable");
		hostServer = startConnectionInstallReceiverServerV1(receiver);
		await once(hostServer, "listening");
	};
	await startHost();
	const host = installHost.createConnectionInstallHostClientV1({
		ca: hostTls.ca,
		signing,
		lookup,
	});
	drain = createConnectionManualInstallationDrainV1({
		store: manual,
		decryptor: {
			decrypt(input) {
				decryptCalls++;
				return decryptor.decrypt(input);
			},
		},
		host: {
			...host,
			async supply(input, signal) {
				supplyCalls++;
				if (loseSupply === "before_host") throw new Error("delivery lost");
				await host.supply(input, signal);
				if (loseSupply === "after_host") throw new Error("confirmation lost");
			},
			async confirmExchange(input, signal) {
				const answer = await host.confirmExchange(input, signal);
				if (loseExchange) throw new Error("answer lost");
				return answer;
			},
		},
		systemAccess: system,
		approval,
		clientName: "Agent Infra",
		namespace,
		receiverPort: hostPort,
		deploymentWorkerId: "worker-a",
		attemptOwner: "worker-a",
	});
}, 240_000);

afterAll(async () => {
	hostServer?.close();
	if (receiver?.status === "available") await receiver.close();
	await readbackServer?.close();
	await manual?.close();
	await installations?.close();
	await associations?.close();
	await client?.end();
	await database?.stop();
	await hostTls?.cleanup();
	await workerTls?.cleanup();
	if (dataDirectory) await rm(dataDirectory, { recursive: true, force: true });
});

beforeEach(async () => {
	hostClockOffset = 0;
	await client`delete from platform.connection_consumer_registrations`;
	await client`delete from platform.connection_manual_install_permits`;
	await client`delete from platform.connection_principal_pin_receipts`;
	await client`delete from platform.connection_principal_pins`;
	await client`delete from platform.connection_manual_installations`;
	await client`delete from platform.connection_installation_commands`;
	await client`delete from platform.connection_installation_authorizations`;
	await client`delete from platform.idempotency_records where scope_type='connection_installation'`;
	await client`update platform.conversation_executions set delivery_fence=3 where execution_id='execution-a'`;
	await client`update platform.session_sandbox_allocations set resource_fence=1 where conversation_id='conversation-a'`;
	await client`update platform.conversation_executions set status='processing',original_submit_host_session_ref='host-a',accepted_original_host_session_ref=null where execution_id='execution-a'`;
	await client`update platform.outbox_items set status='processing',lease_owner='worker-a',lease_expires_at=now()+interval '1 hour' where id='item-a'`;
	await associate(1);
	await associate(1, "agent-b", credentialB);
	connection.requests.length = 0;
	connection.losePost = false;
	connection.loseGet = false;
	connection.loseDelete = false;
	loseExchange = false;
	deleteHook = undefined;
	connection.codes.clear();
	readbacks.length = 0;
	readbackHook = undefined;
	loseSupply = undefined;
	supplyCalls = 0;
	decryptCalls = 0;
	// Each case starts without the previous case's pending OAuth markers.
	const records = join(
		dataDirectory,
		"codex-driver.json.native",
		"conversations",
		"standard-mcp-oauth",
		"records",
	);
	for (const name of await readdir(records).catch(() => [] as string[]))
		if (name.startsWith("current-"))
			await rm(join(records, name), { force: true });
});

async function begin(user = "alice", suffix = "a", authorization = use) {
	return authorization.executeInstallation({
		userId: user,
		identityRevision: "identity-r1",
		command: "begin",
		executionId: `execution-${suffix}`,
		idempotencyKey: randomUUID(),
		requestId: "request",
		traceId: "trace",
	});
}
async function status(authorizationId: string, user = "alice") {
	return use.executeInstallation({
		userId: user,
		identityRevision: "identity-r1",
		command: "status",
		authorizationId,
		requestId: "request",
		traceId: "trace",
	});
}
const tick = (executions: readonly string[] = []) =>
	drain.drain(executions, new AbortController().signal);

async function noCredentialStored() {
	const rows = await client`
		select row_to_json(t)::text as value from (
			select * from platform.connection_manual_installations) t
		union all select row_to_json(t)::text from (select * from platform.connection_installation_commands) t
		union all select row_to_json(t)::text from (select * from platform.connection_installation_authorizations) t
		union all select row_to_json(t)::text from (select * from platform.audit_events) t`;
	expect(JSON.stringify(rows)).not.toContain(credential);
	expect(JSON.stringify(rows)).not.toContain(
		credential.slice("conn_consumer_".length),
	);
	expect(JSON.stringify(rows)).not.toContain(
		credentialB.slice("conn_consumer_".length),
	);
}

const hostOAuthRoot = () =>
	join(
		dataDirectory,
		"codex-driver.json.native",
		"conversations",
		"standard-mcp-oauth",
	);
/** The Host's private OAuth transaction key of one installation. */
async function hostTransactionKey(authorizationId: string) {
	const records = join(hostOAuthRoot(), "records");
	for (const name of await readdir(records)) {
		if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
		const record = JSON.parse(await readFile(join(records, name), "utf8"));
		if (record.authorizationId === authorizationId) return name.slice(0, -5);
	}
	throw new Error("no Host OAuth transaction");
}
/** The Host's private material files (code, verifier, Token copies) of a transaction. */
async function hostMaterialsOf(key: string) {
	return (await readdir(join(hostOAuthRoot(), "materials")))
		.filter((name) => name.startsWith(`${key}.`))
		.map((name) => name.slice(key.length + 1))
		.sort();
}
async function hostMaterials(authorizationId: string) {
	return hostMaterialsOf(await hostTransactionKey(authorizationId));
}

/** Runs the first begin while the callback mapping CAS is rejected: begin stays unknown. */
async function firstBeginWithoutMapping() {
	await client`
		create function platform.test_reject_first_connection_mapping()
		returns trigger language plpgsql as $$
		begin
			return null;
		end
		$$`;
	try {
		await client`
			create trigger test_reject_first_connection_mapping
			before update on platform.connection_installation_authorizations
			for each row when (old.binding->'callback' is null and new.binding->'callback' is not null)
			execute function platform.test_reject_first_connection_mapping()`;
		expect(await tick()).toBe(1);
	} finally {
		await client`drop trigger if exists test_reject_first_connection_mapping on platform.connection_installation_authorizations`;
		await client`drop function platform.test_reject_first_connection_mapping()`;
	}
}

/** Stops the Host process state: its in-memory supply slots are gone; the private volume stays. */
async function restartHost() {
	const server = hostServer;
	if (server) {
		server.closeAllConnections();
		server.close();
		await once(server, "close");
	}
	if (receiver?.status === "available") await receiver.close();
	await startHost();
}

describe("original p3 candidate manual Connection delivery", {
	timeout: 20_000,
}, () => {
	const providers = ["codex", "claude", "pi", "opencode"] as const;
	type Provider = (typeof providers)[number];

	async function queueOriginalInstallation(provider: Provider) {
		const suffix = `p3-${provider}-${randomBytes(5).toString("hex")}`;
		const agentId = `agent-${suffix}`;
		const conversationId = `conversation-${suffix}`;
		const prepareId = `conversation:sandbox:${conversationId}:1`;
		await seedAgent(agentId);
		await seedExecution("alice", suffix, "worker-a", agentId);
		await associate(
			1,
			agentId,
			`conn_consumer_${randomBytes(32).toString("base64url")}`,
		);
		// Keep the Workload and current Agent revisions distinct from the
		// original Session's Runtime revision (ADR-0028).
		const deployment = {
			...workloadDesiredFixture(1, agentId, "internal-only"),
			workloadRevision: 2,
		};
		const configurationRevision = 3;
		const fixture = await previewCandidateAdoptionFixtureV1({
			slot: "p3",
			agentId,
			userId: "alice",
			stdioProvider: provider,
			configurationRevision,
			runtimeRevision: deployment.configRevision,
			imageDigest: deployment.imageDigest,
			time: Date.now(),
			validUntil: Date.now() + 5 * 60_000,
		});
		const stdio = fixture.stdio;
		if (!stdio) throw new Error("missing fixture binding");
		const base = {
			...sessionSandboxTemplateBindingFixture(
				deployment.imageDigest,
				stdio.driver,
			),
			templateId: provider,
		};
		const binding = installedPaseoStdioModelBindingV1(stdio, [base]);
		const modelProjection = sessionSandboxModelProjectionFixture({
			agentId,
			configurationRevision: deployment.configRevision,
			...binding,
		});
		await client`update platform.session_sandbox_allocations
			set resource_policy=${client.json({
				namespace: p3Namespace,
				configurationRevision: deployment.configRevision,
				workloadRevision: deployment.workloadRevision,
				imageDigest: deployment.imageDigest,
			})}, resource_observation=replace(resource_observation::text,
				${namespace},${p3Namespace})::jsonb
			where conversation_id=${conversationId}`;
		await client`insert into platform.conversation_audit_events
			(id, conversation_id, agent_id, actor_id, action, trace_id, request_id, occurred_at, details)
			select ${randomUUID()}, conversation_id, agent_id, actor_id, 'conversation.sandbox.allocated',
				'trace-p3', 'request-p3', now(),
				jsonb_build_object('sandboxId',sandbox_id,'sessionGeneration',session_generation,
					'paseoStdioCandidate',${client.json(paseoStdioCandidateIdentityV1(stdio))}::jsonb)
			from platform.session_sandbox_allocations where conversation_id=${conversationId}`;
		await client`insert into platform.outbox_items
			(id, scope_type, scope_id, operation, payload, status, trace_id)
			values (${prepareId},'conversation',${conversationId},
				'conversation.sandbox.reconcile.v1',${client.json({
					schemaVersion: 1,
					conversationId,
					sessionGeneration: 1,
					deployment,
					modelProjection,
				})},'succeeded','trace-p3')`;
		for (const revision of [deployment.configRevision, configurationRevision]) {
			await client`insert into platform.agent_configuration_revisions
				(agent_id, revision, runtime_revision, source_reference, configuration, created_at)
				values (${agentId},${revision},${deployment.configRevision},'stdio-installation-fixture',${client.json(
					{
						schemaVersion: 2,
						agentId,
						revision,
						source: {
							kind: "standard",
							templateId: provider,
							imageDigest: deployment.imageDigest,
						},
					},
				)},now())`;
		}
		await client`update platform.agents set current_configuration_revision=${configurationRevision} where id=${agentId}`;
		await client`update platform.conversation_executions set status='completed',
			accepted_original_host_session_ref=original_submit_host_session_ref
			where execution_id=${`execution-${suffix}`}`;
		await client`update platform.outbox_items set status='succeeded',
			lease_owner=null,lease_expires_at=null where id=${`item-${suffix}`}`;
		await client`update platform.conversations set status='ready' where id=${conversationId}`;
		const releaseReadbacks: { occupancy: number; prepareStatus: unknown }[] =
			[];
		const candidateAdmission = await fixture.apiAdmission(async () => {
			const [prepare] =
				await client`select c.status from platform.connection_installation_commands c
				join platform.connection_installation_authorizations a on a.id=c.authorization_id
				where a.execution_id=${`execution-${suffix}`} and c.command='prepare'`;
			releaseReadbacks.push({
				occupancy: fixture.decisions.length,
				prepareStatus: prepare?.status,
			});
		});
		const options = {
			databaseUrl: database.databaseUrl,
			directory,
			manualInstallation: policy,
			candidateAdmission,
		};
		const applicant =
			new PostgresConnectionInstallationAuthorizationTransactionV1(options);
		let installation: Awaited<ReturnType<typeof begin>>;
		try {
			installation = await begin(
				"alice",
				suffix,
				createConnectionInstallationAuthorizationV1({ store: applicant }),
			);
		} finally {
			await applicant.close();
		}
		expect(installation.status).toBe("awaiting_confirmation");
		expect(releaseReadbacks).toEqual([
			{ occupancy: 1, prepareStatus: "pending" },
		]);
		expect(fixture.decisions).toHaveLength(0);
		return {
			fixture,
			stdio,
			base,
			installation,
			conversationId,
			prepareId,
			agentId,
		};
	}

	type Queued = Awaited<ReturnType<typeof queueOriginalInstallation>>;
	type HostCommand = Parameters<
		installHost.ConnectionInstallHostClientV1["command"]
	>[0];
	function registered(input: HostCommand): ConnectionInstallCommandResponseV1 {
		const {
			registrationKeyHash: _hash,
			endpoint: _endpoint,
			...registration
		} = input.template.registration;
		return {
			schemaVersion: 1,
			outcome: "registered",
			commandId: input.commandId,
			receipt: {
				...registration,
				registrationKey: input.registrationKey,
				clientId: "fixture-client",
				clientStatus: "ACTIVE",
				consumerId: "fixture-consumer",
				createdAt: new Date().toISOString(),
				instanceId: "fixture-instance",
				instanceStatus: "ACTIVE",
				principalId: null,
				status: "ACTIVE",
			},
		};
	}

	async function candidateWorker(
		row: Queued,
		options: {
			workerNamespace?: string;
			withdrawn?: boolean;
			selectDifferentAgent?: boolean;
			selectDifferentUser?: boolean;
			firstBegin?: installHost.ConnectionInstallHostClientV1["firstBegin"];
			supply?: () => Promise<void>;
			command?: (
				input: HostCommand,
			) => Promise<ConnectionInstallCommandResponseV1>;
		} = {},
	) {
		const { fixture, stdio, base, agentId } = row;
		const activeStdio = options.selectDifferentUser
			? { ...stdio, scope: { ...stdio.scope, userIds: ["bob"] } }
			: stdio;
		const decrypt = vi.fn(async () => ({
			outcome: "decrypted" as const,
			plaintext: new Uint8Array(64),
		}));
		const supply = vi.fn(options.supply ?? (async () => {}));
		const command = vi.fn(
			options.command ?? (async (input: HostCommand) => registered(input)),
		);
		const firstBegin = vi.fn(options.firstBegin);
		const confirmBindingReadback = vi.fn();
		const confirmExchange = vi.fn();
		const host = vi
			.spyOn(installHost, "createConnectionInstallHostClientV1")
			.mockReturnValue({
				supply,
				command,
				firstBegin,
				beginStatus: vi.fn(),
				confirmBindingReadback,
				confirmExchange,
			});
		const keyringFactory = vi
			.spyOn(secretWorker, "createWorkloadSecretKeyringDecryptorV1")
			.mockReturnValue({ decrypt });
		const decision = resolveConnectionManualInstallationDeploymentV1({
			systemAccess: system,
			approval,
			exceptionApproval: dynamic.principalMapping,
			clientName: policy.clientName,
			confirmedPrincipals: { status: "complete", principals: [] },
			callbackDelivery: "ready",
		});
		if (decision.status !== "enabled") throw new Error(decision.reason);
		try {
			const bootstrap = connectionManualInstallationBootstrapV1(decision, {
				port: 3443,
				workerOrigin: `https://${workerService}:${await freePort()}/`,
				apiSelector: {},
				tlsSecretForSandbox: () => ({ name: "fixture", key: "tls" }),
				callbackAuthSecretRef: { name: "fixture", key: "auth" },
				workerCaSecretRef: { name: "fixture", key: "ca" },
			});
			const worker = await assembleConnectionManualInstallationWorkerV1({
				decision,
				bootstrap,
				worker: {
					hostCaFile: join(hostTls.directory, "ca.crt"),
					readbackCertFile: join(workerTls.directory, "tls.crt"),
					readbackKeyFile: join(workerTls.directory, "tls.key"),
					keyring,
				},
				databaseUrl: database.databaseUrl,
				directory,
				namespace: options.workerNamespace ?? p3Namespace,
				signing,
				serviceToken: deploymentServiceToken,
				attemptOwner: "worker-a",
				readbackHost: "127.0.0.1",
				candidateAgentId: options.withdrawn ? undefined : agentId,
				holdCandidateDecision: connectionManualInstallationCandidateDecisionV1(
					{
						policy: { namespace: p3Namespace },
						paseoStdioCandidate: options.withdrawn
							? undefined
							: options.selectDifferentAgent
								? { ...stdio, target: { ...stdio.target, agentId: "agent-b" } }
								: activeStdio,
						templateModelBindings: [base],
					},
					createWorkerCandidateDecisionHoldV1({
						stdio: activeStdio,
						candidate: activeStdio,
						adoption: fixture.adoption,
					}),
				),
			});
			return {
				...worker,
				tick: () => worker.manual.drain([], new AbortController().signal),
				decrypt,
				supply,
				command,
				firstBegin,
				confirmBindingReadback,
				confirmExchange,
			};
		} finally {
			host.mockRestore();
			keyringFactory.mockRestore();
		}
	}

	async function commandState(row: Queued, kind = "prepare") {
		const [command] =
			await client`select id, status, attempt_id from platform.connection_installation_commands
			where command=${kind} and authorization_id=${row.installation.authorizationId}`;
		return command;
	}

	it.each(providers)(
		"takes one deployment decision and sends the original %s installation once",
		async (provider) => {
			const row = await queueOriginalInstallation(provider);
			const worker = await candidateWorker(row, {
				supply: async () => {
					expect(row.fixture.decisions).toHaveLength(1);
				},
				command: async (input) => {
					expect(row.fixture.decisions).toHaveLength(1);
					const original = await commandState(row);
					expect(input).toMatchObject({
						command: "prepare",
						commandId: original?.id,
						attemptId: original?.attempt_id,
						template: {
							principal: { kind: "user", id: "alice" },
							reference: {
								agentId: row.agentId,
								conversationId: row.conversationId,
								sessionGeneration: 1,
							},
						},
					});
					return registered(input);
				},
			});
			try {
				await worker.tick();
				expect(row.fixture.decisions).toHaveLength(0);
				expect((await commandState(row))?.status).toBe("completed");
				row.fixture.close();
				await worker.tick();
				expect((await commandState(row, "begin"))?.status).toBe("rejected");
				expect(worker.decrypt).toHaveBeenCalledTimes(1);
				expect(worker.supply).toHaveBeenCalledTimes(1);
				expect(worker.command).toHaveBeenCalledTimes(1);
				expect(worker.firstBegin).toHaveBeenCalledTimes(0);
			} finally {
				await worker.close();
			}
		},
	);

	it.each([
		...providers.map((provider) => [provider, "withdrawn"] as const),
		["codex", "closed"],
		["codex", "expired"],
		["codex", "stale deployment"],
		["codex", "wrong workload revision"],
		["codex", "wrong user"],
		["codex", "wrong scope user"],
		["codex", "wrong selected Agent"],
		["codex", "wrong Agent"],
		["codex", "wrong generation"],
		["codex", "missing evidence"],
	] as const)(
		"terminates a queued %s candidate before supply when %s",
		async (provider, mode) => {
			const row = await queueOriginalInstallation(provider);
			if (mode === "closed") row.fixture.close();
			if (mode === "expired")
				row.fixture.assumptions.time = row.stdio.scope.validUntil + 1;
			if (mode === "stale deployment") row.fixture.assumptions.stale = true;
			if (mode === "wrong workload revision")
				await client`update platform.outbox_items set payload=jsonb_set(payload,'{deployment,workloadRevision}','1')
				where id=${row.prepareId}`;
			if (mode === "wrong user")
				await client`update platform.conversation_audit_events set actor_id='bob' where conversation_id=${row.conversationId}`;
			if (mode === "wrong Agent")
				await client`update platform.conversation_audit_events set agent_id='agent-b' where conversation_id=${row.conversationId}`;
			if (mode === "wrong generation")
				await client`update platform.conversation_audit_events set details=jsonb_set(details,'{sessionGeneration}','2')
					where conversation_id=${row.conversationId}`;
			if (mode === "missing evidence") {
				await client`delete from platform.conversation_audit_events where conversation_id=${row.conversationId}`;
				await client`delete from platform.outbox_items where id=${row.prepareId}`;
			}
			const worker = await candidateWorker(row, {
				withdrawn: mode === "withdrawn",
				selectDifferentAgent: mode === "wrong selected Agent",
				selectDifferentUser: mode === "wrong scope user",
			});
			try {
				await worker.tick();
				expect(worker.decrypt).toHaveBeenCalledTimes(0);
				expect(worker.supply).toHaveBeenCalledTimes(0);
				expect(worker.command).toHaveBeenCalledTimes(0);
				expect(row.fixture.decisions).toHaveLength(0);
				expect((await commandState(row))?.status).toBe("rejected");
			} finally {
				await worker.close();
			}
		},
	);

	it.each([
		["agent-infra-preview-p3", "rejected", 0],
		["agent-infra-preview-p2", "completed", 1],
	] as const)(
		"keeps the scope of a p2 original receiver when draining from %s",
		async (workerNamespace, expectedStatus, sends) => {
			const row = await queueOriginalInstallation("codex");
			await client`update platform.session_sandbox_allocations
			set resource_policy=jsonb_set(resource_policy,'{namespace}','"agent-infra-preview-p2"'::jsonb),
				resource_observation=replace(resource_observation::text,${p3Namespace},'agent-infra-preview-p2')::jsonb
			where conversation_id=${row.conversationId}`;
			const worker = await candidateWorker(row, {
				workerNamespace,
				withdrawn: true,
			});
			try {
				await worker.tick();
				expect((await commandState(row))?.status).toBe(expectedStatus);
				expect(worker.decrypt).toHaveBeenCalledTimes(sends);
				expect(worker.supply).toHaveBeenCalledTimes(sends);
				expect(worker.command).toHaveBeenCalledTimes(sends);
				expect(row.fixture.decisions).toHaveLength(0);
			} finally {
				await worker.close();
			}
		},
	);

	it.each(providers)(
		"keeps the original %s authorization and revokes its registered key after candidate withdrawal",
		async (provider) => {
			const row = await queueOriginalInstallation(provider);
			const authorizationId = row.installation.authorizationId;
			const worker = await candidateWorker(row, {
				async command(input) {
					if (input.command === "prepare") return registered(input);
					expect(input).toMatchObject({
						command: "revoke",
						expected: {
							consumerId: "fixture-consumer",
							clientId: "fixture-client",
							instanceId: "fixture-instance",
						},
					});
					return {
						schemaVersion: 1,
						commandId: input.commandId,
						outcome: "revoked",
					};
				},
				async firstBegin(input) {
					expect(row.fixture.decisions).toHaveLength(1);
					const configuration = input.configuration;
					const url = new URL(configuration.authorizationEndpoint);
					url.search = new URLSearchParams({
						client_id: configuration.clientId,
						code_challenge: "a".repeat(43),
						code_challenge_method: "S256",
						redirect_uri: configuration.callbackUrl,
						resource: configuration.resource,
						response_type: "code",
						scope: configuration.scope,
						state: "b".repeat(64),
					}).toString();
					return {
						schemaVersion: 1,
						authorizationId,
						phase: "awaiting_callback",
						expiresAt: input.authorizationExpiresAt,
						authorizationUrl: url.href,
					};
				},
			});
			try {
				await worker.tick();
				await worker.tick();
				expect((await commandState(row, "begin"))?.status).toBe("completed");
				const [stored] =
					await client`select binding->'callback'->>'stateHash' as state_hash
				from platform.connection_installation_authorizations where id=${authorizationId}`;
				const stateHash = stored?.state_hash as string;
				const claimed = await use.callback.claim({
					stateHash,
					now: Date.now(),
				});
				expect(
					await use.callback.settle({
						stateHash,
						attemptId: claimed?.attemptId as string,
						now: Date.now(),
						status: "delivered",
					}),
				).toBe(true);
				await use.executeInstallation({
					userId: "alice",
					identityRevision: "identity-r1",
					command: "confirm",
					authorizationId,
					idempotencyKey: randomUUID(),
					requestId: "request",
					traceId: "trace",
				});
				row.fixture.close();
				await worker.tick();
				expect((await commandState(row, "confirm"))?.status).toBe("rejected");
				expect(worker.confirmBindingReadback).toHaveBeenCalledTimes(0);
				expect(worker.confirmExchange).toHaveBeenCalledTimes(0);
				const [before] =
					await client`select status, expires_at from platform.connection_installation_authorizations
				where id=${authorizationId}`;
				expect(before?.status).toBe("confirmed");
				const [permits] =
					await client`select count(*)::int as permits from platform.connection_manual_install_permits
				where authorization_id=${authorizationId}`;
				expect(permits?.permits).toBe(0);
				// Seed the authority's already-enqueued compensating revoke, then exercise
				// the real dispatch, original Session predicates and terminal receipt.
				await client.begin(async (tx) => {
					await tx`update platform.connection_manual_installations set revoke_state='pending'
					where authorization_id=${authorizationId}`;
					await tx`insert into platform.connection_installation_commands
					(id, authorization_id, command, idempotency_key, request_digest, status)
					values (${randomUUID()},${authorizationId},'revoke','fixture-revoke',${"f".repeat(64)},'pending')`;
				});
				await worker.tick();
				expect((await commandState(row, "revoke"))?.status).toBe("completed");
				const [after] =
					await client`select a.expires_at, m.revoke_state from platform.connection_installation_authorizations a
				join platform.connection_manual_installations m on m.authorization_id=a.id where a.id=${authorizationId}`;
				expect(after).toMatchObject({
					expires_at: before?.expires_at,
					revoke_state: "revoked",
				});
				expect(
					worker.command.mock.calls.map(([input]) => input.command),
				).toEqual(["prepare", "revoke"]);
				expect(worker.firstBegin).toHaveBeenCalledTimes(1);
				expect(row.fixture.decisions).toHaveLength(0);
			} finally {
				await worker.close();
			}
		},
	);

	it.each(providers)(
		"holds the original %s decision through a concurrent close and reconciles a lost registration reply",
		async (provider) => {
			const row = await queueOriginalInstallation(provider);
			const started = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			const worker = await candidateWorker(row, {
				supply: async () => {
					started.resolve();
					await finish.promise;
				},
				command: async (input) => {
					if (input.command === "prepare")
						throw new Error("controlled lost reply");
					expect(input.command).toBe("status");
					return registered(input);
				},
			});
			try {
				const pending = worker.tick();
				await Promise.race([
					started.promise,
					pending.then(() => {
						throw new Error("supply was not reached");
					}),
				]);
				row.fixture.close();
				expect(row.fixture.decisions).toHaveLength(1);
				finish.resolve();
				await pending;
				expect((await commandState(row))?.status).toBe("unknown");
				expect(row.fixture.decisions).toHaveLength(1);
				await status(row.installation.authorizationId);
				await worker.tick();
				expect((await commandState(row, "status"))?.status).toBe("completed");
				expect(row.fixture.decisions).toHaveLength(0);
				await worker.tick();
				expect((await commandState(row, "begin"))?.status).toBe("rejected");
				expect(worker.decrypt).toHaveBeenCalledTimes(1);
				expect(worker.supply).toHaveBeenCalledTimes(1);
				expect(
					worker.command.mock.calls.map(([input]) => input.command),
				).toEqual(["prepare", "status"]);
				expect(worker.firstBegin).toHaveBeenCalledTimes(0);
			} finally {
				finish.resolve();
				await worker.close();
			}
		},
	);
});

describe("first manual Owner EP-1060 install over real TLS, Store and Host (§13.5.5–§13.5.7)", () => {
	it.each(["manual", "automatic-v2"])(
		"supplies, prepares once, CASes the receipt and fixes the configuration in the first begin (%s)",
		async (source) => {
			if (source === "automatic-v2") {
				const intent = planConnectionConsumerRegistrationV1({
					policy: {
						schemaVersion: 1,
						sourceNamespace: "host-v2",
						revision: "approved-v2",
						callbackUrl: system.oauthCallbackUrl,
						resource: "https://connection.test/mcp",
						scope: "mcp",
					},
					platformAgentId: "agent-a",
					platformOwnerId: "owner",
					consumerName: "Agent",
				});
				const receipt = {
					schemaVersion: 1,
					operationId: intent.operationId,
					sourceNamespace: intent.sourceNamespace,
					sourceKey: intent.sourceKey,
					consumerId: "connection-agent-a",
					consumerRevision: "1",
					registrationId: "host-registration-v2",
					requestDigest: intent.requestDigest,
				};
				await client`insert into platform.connection_consumer_registrations(operation_id,agent_id,source_namespace,source_key,request_digest,idempotency_key,request,status,consumer_id,receipt,consumer_revision,association_revision,registered_at)
				values (${intent.operationId},'agent-a',${intent.sourceNamespace},${intent.sourceKey},${intent.requestDigest},${intent.idempotencyKey},${client.json(intent as never)},'registered','connection-agent-a',${client.json(receipt)},'1',1,clock_timestamp())`;
			}
			const projection = await begin();
			expect(await tick()).toBe(1);
			expect(connection.requests).toHaveLength(1);
			const [row] =
				await client`select registration_key, registration_state, supply_state, client_id from platform.connection_manual_installations where authorization_id=${projection.authorizationId}`;
			expect(connection.requests[0]).toEqual({
				method: "POST",
				path: "/connection/v1/agents/connection-agent-a/oauth-clients",
				key: row?.registration_key,
				bearer: `Bearer ${credential}`,
			});
			expect(row).toMatchObject({
				registration_state: "registered",
				supply_state: "confirmed",
			});
			// The Host checked the supply record before decrypting and the command before sending.
			expect(readbacks.slice(0, 3)).toEqual([
				"supply_delivery:supply",
				"command:prepare",
				"registration_result:prepare",
			]);
			expect(await tick()).toBe(1);
			// The first begin never contacts Connection; it only fixes the configuration and link.
			expect(connection.requests).toHaveLength(1);
			const bound = await status(projection.authorizationId);
			const link = new URL(
				(bound as { authorizationUrl?: string }).authorizationUrl ?? "",
			);
			expect(link.origin + link.pathname).toBe(
				"https://connection.test/oauth/authorize",
			);
			expect(link.searchParams.get("client_id")).toBe(row?.client_id);
			expect(link.searchParams.get("redirect_uri")).toBe(
				system.oauthCallbackUrl,
			);
			// §13.5.6: the Host fixed the same descriptor the Store bound at the receipt CAS.
			const [fixed] = await client`
			select descriptor, descriptor_digest, consumer_id, instance_id from platform.connection_manual_installations
			where authorization_id=${projection.authorizationId}`;
			expect(fixed?.descriptor).toMatchObject({
				registrationKey: row?.registration_key,
				clientId: row?.client_id,
				consumerId: fixed?.consumer_id,
				instanceId: fixed?.instance_id,
				principalMapping: {
					kind: "consistency-exception-v1",
					policy: dynamic.principalMapping.policy,
					pinnedPrincipalId: null,
				},
				readbackContract: dynamic.readbackContract,
				publicationContract: dynamic.publicationContract,
			});
			const consumption = JSON.parse(
				await readFile(
					join(
						dataDirectory,
						"codex-driver.json.native",
						"conversations",
						"standard-mcp-oauth",
						"records",
						`install-first-begin-${createHash("sha256").update(projection.authorizationId).digest("hex")}.json`,
					),
					"utf8",
				),
			);
			expect(consumption.descriptor).toEqual(fixed?.descriptor);
			expect(consumption.descriptorDigest).toBe(fixed?.descriptor_digest);
			// Duplicate drains find nothing to resend.
			expect(await tick()).toBe(0);
			expect(connection.requests).toHaveLength(1);
			await noCredentialStored();
		},
	);

	/** The API's callback delivery to the original Host (code + state; PKCE checked by the fake). */
	async function deliverHostCallback(
		authorizationUrl: string,
		host = { origin: hostOrigin, ca: hostTls.ca, callback: callbackAuth },
	) {
		const link = new URL(authorizationUrl);
		const code = `synthetic-code-${randomBytes(12).toString("hex")}`;
		connection.codes.set(code, link.searchParams.get("code_challenge") ?? "");
		const body = JSON.stringify({
			schemaVersion: 1,
			state: link.searchParams.get("state"),
			issuer: system.issuer,
			code,
		});
		return new Promise<number>((resolve, reject) => {
			const sent = httpsRequest(
				new URL("/internal/runtime/oauth/v1/callback", host.origin),
				{
					method: "POST",
					ca: host.ca,
					lookup,
					headers: {
						authorization: `Bearer ${host.callback}`,
						"content-type": "application/json",
						"content-length": Buffer.byteLength(body),
					},
				},
				(response) => {
					response.resume();
					response.on("end", () => resolve(response.statusCode ?? 0));
				},
			);
			sent.on("error", reject);
			sent.end(body);
		});
	}

	/** First begin, consumed callback and the original user's explicit confirm. */
	async function confirmedInstall() {
		const projection = await begin();
		expect(await tick()).toBe(1);
		expect(await tick()).toBe(1);
		const bound = await status(projection.authorizationId);
		expect(
			await deliverHostCallback(
				(bound as { authorizationUrl?: string }).authorizationUrl ?? "",
			),
		).toBe(200);
		const [mapped] =
			await client`select binding->'callback'->>'stateHash' as hash from platform.connection_installation_authorizations where id=${projection.authorizationId}`;
		const stateHash = mapped?.hash as string;
		const claimed = await use.callback.claim({ stateHash, now: Date.now() });
		expect(
			await use.callback.settle({
				stateHash,
				attemptId: claimed?.attemptId as string,
				now: Date.now(),
				status: "delivered",
			}),
		).toBe(true);
		expect(
			await use.executeInstallation({
				userId: "alice",
				identityRevision: "identity-r1",
				command: "confirm",
				authorizationId: projection.authorizationId,
				idempotencyKey: randomUUID(),
				requestId: "request",
				traceId: "trace",
			}),
		).toMatchObject({ status: "confirmed" });
		const [row] =
			await client`select registration_key from platform.connection_manual_installations where authorization_id=${projection.authorizationId}`;
		return { projection, registrationKey: row?.registration_key as string };
	}
	const confirmState = (authorizationId: string) => client`
		select
			(select count(*)::int from platform.connection_principal_pins) as pins,
			(select count(*)::int from platform.connection_principal_pin_receipts where authorization_id=${authorizationId}) as receipts,
			(select a.status from platform.connection_installation_authorizations a where a.id=${authorizationId}) as status,
			(select string_agg(command || ':' || status, ',' order by created_at, command)
				from platform.connection_installation_commands
				where authorization_id=${authorizationId} and (command like 'confirm%' or command='revoke')) as commands`;
	// Begin, callback, confirm and the phase run over real TLS in one test; the
	// default 5 s is too tight when the whole package runs in parallel.
	const confirmTimeout = 20_000;

	// §13.5.6 exception confirm, phase 1 over the real Store, Worker and Host.
	it(
		"reads the binding back, pins, and exchanges the original code once in phase 2",
		async () => {
			const { projection, registrationKey } = await confirmedInstall();
			// The user approved the installation in Connection: the instance now names a Principal.
			const known = connection.receipts.get(registrationKey) as Record<
				string,
				unknown
			>;
			connection.receipts.set(registrationKey, {
				...known,
				principalId: "principal-a",
			});
			readbacks.length = 0;
			expect(await tick()).toBe(1);
			// Phase 2 completed without publication evidence, so no permit: the
			// same attempt ends the logical confirm at once and queues the revoke
			// of the original key; MCP stays closed.
			expect(await confirmState(projection.authorizationId)).toEqual([
				{
					pins: 1,
					receipts: 1,
					status: "revoked",
					commands:
						"confirm:unknown,confirm_binding_readback:completed,confirm_exchange:completed,revoke:pending",
				},
			]);
			const [pin] =
				await client`select issuer, principal_id, user_id from platform.connection_principal_pins`;
			expect(pin).toEqual({
				issuer: system.issuer,
				principal_id: "principal-a",
				user_id: "alice",
			});
			// Phase 1 checked its command around its GET; phase 2 checked the receipt,
			// the fixed transaction's supply, the receipt after its GET and after its
			// private record, then exchanged once.
			expect(readbacks).toEqual([
				"command:confirm_binding_readback",
				"command:confirm_binding_readback",
				"command:confirm_exchange",
				"supply:supply",
				"command:confirm_exchange",
				"command:confirm_exchange",
			]);
			expect(
				connection.requests.map(({ method, path }) => `${method} ${path}`),
			).toEqual([
				"POST /connection/v1/agents/connection-agent-a/oauth-clients",
				`GET /connection/v1/agents/connection-agent-a/oauth-clients/${registrationKey}`,
				`GET /connection/v1/agents/connection-agent-a/oauth-clients/${registrationKey}`,
				"POST /oauth/token",
			]);
			// The code was used once; the next tick only revokes the original key and
			// never exchanges again.
			expect(connection.codes.size).toBe(0);
			expect(await tick()).toBe(1);
			expect(
				connection.requests
					.slice(4)
					.map(({ method, path }) => `${method} ${path}`),
			).toEqual([
				`DELETE /connection/v1/agents/connection-agent-a/oauth-clients/${encodeURIComponent(registrationKey)}`,
			]);
			expect(await tick()).toBe(0);
			expect(connection.requests).toHaveLength(5);
			await noCredentialStored();
		},
		confirmTimeout,
	);

	/** Confirmed install whose Connection instance now names principal-a. */
	async function approvedInstall() {
		const installed = await confirmedInstall();
		const known = connection.receipts.get(installed.registrationKey) as Record<
			string,
			unknown
		>;
		connection.receipts.set(installed.registrationKey, {
			...known,
			principalId: "principal-a",
		});
		return installed;
	}
	it.each(["confirm_binding_readback", "confirm_exchange"] as const)(
		"sends nothing in %s after Store readback exhausts the Grant",
		async (phase) => {
			await withDynamicPublication(publicationContract, async () => {
				await approvedInstall();
				let atExpiry: number | undefined;
				readbackHook = async (request) => {
					if (request.command?.command === phase && atExpiry === undefined) {
						atExpiry = connection.requests.length;
						hostClockOffset = 35_000;
					}
				};
				try {
					await tick();
					if (atExpiry === undefined)
						throw new Error("phase was never checked");
					expect(connection.requests).toHaveLength(atExpiry);
					expect(tokenRequests()).toEqual([]);
				} finally {
					hostClockOffset = 0;
					readbackHook = undefined;
				}
			});
		},
		confirmTimeout * 2,
	);

	const exchangedNothing = () =>
		expect(
			connection.requests.filter(({ path }) => path === "/oauth/token"),
		).toEqual([]);

	const deleteOriginal = (registrationKey: string) =>
		`DELETE /connection/v1/agents/connection-agent-a/oauth-clients/${encodeURIComponent(registrationKey)}`;
	const tokenRequests = () =>
		connection.requests.filter(({ path }) => path === "/oauth/token");

	it(
		"closes an exchanged install without a permit at once, deletes its original key and erases the Host's Token copy",
		async () => {
			const { projection, registrationKey } = await approvedInstall();
			expect(await tick()).toBe(1);
			// No publication evidence yet, so no permit: the confirm ends at once,
			// without waiting for its attempt to lapse.
			expect((await confirmState(projection.authorizationId))[0]).toMatchObject(
				{
					status: "revoked",
					commands:
						"confirm:unknown,confirm_binding_readback:completed,confirm_exchange:completed,revoke:pending",
				},
			);
			expect(await hostMaterials(projection.authorizationId)).toContain(
				"access",
			);
			expect(await tick()).toBe(1);
			const [row] =
				await client`select revoke_state from platform.connection_manual_installations where authorization_id=${projection.authorizationId}`;
			expect(row?.revoke_state).toBe("revoked");
			expect(
				connection.requests.map(({ method, path }) => `${method} ${path}`),
			).toEqual([
				"POST /connection/v1/agents/connection-agent-a/oauth-clients",
				`GET /connection/v1/agents/connection-agent-a/oauth-clients/${registrationKey}`,
				`GET /connection/v1/agents/connection-agent-a/oauth-clients/${registrationKey}`,
				"POST /oauth/token",
				deleteOriginal(registrationKey),
			]);
			expect(
				(connection.receipts.get(registrationKey) as { status?: string })
					.status,
			).toBe("REVOKED");
			// Connection confirmed the revoke of the original key, so the Host
			// erased this installation's code, verifier and Token copies.
			expect(await hostMaterials(projection.authorizationId)).toEqual([]);
			expect(await tick()).toBe(0);
			await noCredentialStored();
		},
		confirmTimeout,
	);

	it(
		"keeps a lost exchange answer unknown, never exchanges again, and revokes and erases by the original key",
		async () => {
			const { projection, registrationKey } = await approvedInstall();
			loseExchange = true;
			expect(await tick()).toBe(1);
			loseExchange = false;
			expect(tokenRequests()).toHaveLength(1);
			expect((await confirmState(projection.authorizationId))[0]).toMatchObject(
				{
					commands:
						"confirm:unknown,confirm_binding_readback:completed,confirm_exchange:unknown",
				},
			);
			expect(await tick()).toBe(1);
			expect((await confirmState(projection.authorizationId))[0]).toMatchObject(
				{
					status: "revoked",
					commands:
						"confirm:unknown,confirm_binding_readback:completed,confirm_exchange:unknown,revoke:completed",
				},
			);
			expect(connection.requests.at(-1)).toMatchObject({
				method: "DELETE",
				path: `/connection/v1/agents/connection-agent-a/oauth-clients/${encodeURIComponent(registrationKey)}`,
			});
			expect(await hostMaterials(projection.authorizationId)).toEqual([]);
			// Nothing is resent: one exchange, one DELETE.
			expect(await tick()).toBe(0);
			expect(tokenRequests()).toHaveLength(1);
			expect(
				connection.requests.filter(({ method }) => method === "DELETE"),
			).toHaveLength(1);
		},
		confirmTimeout,
	);

	it(
		"keeps the Host's Token copy and the revoke unknown when Connection's DELETE answer is lost",
		async () => {
			const { projection, registrationKey } = await approvedInstall();
			expect(await tick()).toBe(1);
			connection.loseDelete = true;
			expect(await tick()).toBe(1);
			const [row] =
				await client`select revoke_state from platform.connection_manual_installations where authorization_id=${projection.authorizationId}`;
			expect(row?.revoke_state).toBe("unknown");
			// The remote revoke is unconfirmed: nothing claims it, and the local
			// copy stays for the Connection owner's verification of the original key.
			expect(await hostMaterials(projection.authorizationId)).toContain(
				"access",
			);
			connection.loseDelete = false;
			expect(await tick()).toBe(0);
			expect(
				connection.requests.filter(({ method }) => method === "DELETE"),
			).toEqual([
				expect.objectContaining({
					path: `/connection/v1/agents/connection-agent-a/oauth-clients/${encodeURIComponent(registrationKey)}`,
				}),
			]);
			expect(tokenRequests()).toHaveLength(1);
		},
		confirmTimeout,
	);

	it(
		"finishes erasing a revoked installation's Token copy after the Host restarts",
		async () => {
			const { projection } = await approvedInstall();
			expect(await tick()).toBe(1);
			expect(await tick()).toBe(1);
			expect(await hostMaterials(projection.authorizationId)).toEqual([]);
			// A crash after the confirmed DELETE left a copy behind.
			const key = await hostTransactionKey(projection.authorizationId);
			await writePrivate(
				join(hostOAuthRoot(), "materials"),
				`${key}.access`,
				"synthetic-leftover",
			);
			await restartHost();
			expect(await hostMaterials(projection.authorizationId)).toEqual([]);
			expect(tokenRequests()).toHaveLength(1);
		},
		confirmTimeout,
	);

	it(
		"erases only the revoked installation revision's copies, never another installation's or user's",
		async () => {
			const { projection } = await approvedInstall();
			expect(await tick()).toBe(1);
			const key = await hostTransactionKey(projection.authorizationId);
			const records = join(hostOAuthRoot(), "records");
			const materials = join(hostOAuthRoot(), "materials");
			const record = JSON.parse(
				await readFile(join(records, `${key}.json`), "utf8"),
			);
			// Valid transactions of another installation, another user, another
			// Agent and another confirmation revision, each with its own Token copy.
			const decoys = [
				{ ...record, authorizationId: randomUUID() },
				{ ...record, principal: { kind: "user", id: "bob" } },
				{ ...record, scope: { ...record.scope, agentId: "agent-b" } },
				{ ...record, confirmationRevision: `${record.confirmationRevision}-2` },
			].map((value) => ({ key: randomBytes(32).toString("hex"), value }));
			try {
				for (const decoy of decoys) {
					await writePrivate(
						records,
						`${decoy.key}.json`,
						JSON.stringify(decoy.value),
					);
					await writePrivate(
						materials,
						`${decoy.key}.access`,
						"synthetic-other",
					);
				}
				expect(await tick()).toBe(1);
				expect(await hostMaterialsOf(key)).toEqual([]);
				for (const decoy of decoys)
					expect(await hostMaterialsOf(decoy.key)).toEqual(["access"]);
			} finally {
				for (const decoy of decoys) {
					await rm(join(records, `${decoy.key}.json`), { force: true });
					await rm(join(materials, `${decoy.key}.access`), { force: true });
				}
			}
		},
		confirmTimeout,
	);

	it(
		"refuses phase 2 and revokes when the binding drifted after the pin",
		async () => {
			const { projection, registrationKey } = await approvedInstall();
			readbackHook = async (request) => {
				if (request.command?.command !== "confirm_exchange") return;
				readbackHook = undefined;
				const known = connection.receipts.get(registrationKey) as Record<
					string,
					unknown
				>;
				connection.receipts.set(registrationKey, {
					...known,
					principalId: "principal-b",
				});
			};
			expect(await tick()).toBe(1);
			// The pin stays (exception item 6); nothing re-pins to the new value.
			expect(await confirmState(projection.authorizationId)).toEqual([
				{
					pins: 1,
					receipts: 1,
					status: "revoked",
					commands:
						"confirm:rejected,confirm_binding_readback:completed,confirm_exchange:rejected,revoke:pending",
				},
			]);
			exchangedNothing();
			expect(connection.codes.size).toBe(1);
		},
		confirmTimeout,
	);

	it.each([
		[
			"the Session resource fence moved",
			() =>
				client`update platform.session_sandbox_allocations set resource_fence=resource_fence+1 where conversation_id='conversation-a'`,
		],
		[
			"the pin was released",
			// An item 6 release: the request facts the release CHECK requires.
			() =>
				client`update platform.connection_principal_pins set released_at=now(),
					release_requested_at=now(), release_reason='administrator',
					release_actor_id='admin-1', release_reference='https://example.test/unpin'`,
		],
		[
			"the first-pin receipt expired",
			() =>
				client`update platform.connection_principal_pin_receipts set expires_at=now()-interval '1 second'`,
		],
	])(
		"reads nothing back and exchanges nothing in phase 2 once %s",
		async (_name, change) => {
			const { projection } = await approvedInstall();
			// The change itself must apply; a fixture refused by the schema would
			// fail the readback for another reason and prove nothing.
			let applied = false;
			readbackHook = async (request) => {
				if (request.command?.command !== "confirm_exchange") return;
				readbackHook = undefined;
				await change();
				applied = true;
			};
			await tick();
			expect(applied).toBe(true);
			const getCount = connection.requests.filter(
				({ method }) => method === "GET",
			).length;
			expect(getCount).toBe(1);
			exchangedNothing();
			const [state] = await confirmState(projection.authorizationId);
			expect(state?.commands).toMatch(/confirm_exchange:(unknown|sending)/);
			expect(state?.commands).not.toContain("confirm_exchange:completed");
		},
		confirmTimeout,
	);

	it(
		"sends no EP-1060 readback and pins nothing once the original claim changes",
		async () => {
			const { projection, registrationKey } = await confirmedInstall();
			const known = connection.receipts.get(registrationKey) as Record<
				string,
				unknown
			>;
			connection.receipts.set(registrationKey, {
				...known,
				principalId: "principal-a",
			});
			readbackHook = async (request) => {
				if (request.command?.command === "confirm_binding_readback")
					await client`update platform.session_sandbox_allocations set resource_fence=resource_fence+1 where conversation_id='conversation-a'`;
			};
			readbacks.length = 0;
			await tick();
			expect(readbacks).toEqual(["command:confirm_binding_readback"]);
			expect(connection.requests.map(({ method }) => method)).toEqual(["POST"]);
			const [state] = await confirmState(projection.authorizationId);
			expect(state).toMatchObject({ pins: 0, receipts: 0 });
			expect(state?.commands).not.toContain(
				"confirm_binding_readback:completed",
			);
			await noCredentialStored();
		},
		confirmTimeout,
	);

	it.each(["missing", "different"])(
		"revokes the original key when the binding readback names a %s Principal",
		async (scenario) => {
			if (scenario === "different") {
				await client`insert into platform.connection_principal_pins
					(id, issuer, principal_id, user_id, policy_ref, policy_revision, verification_deadline)
					values ('old-pin', ${system.issuer},'principal-a','alice',
						${dynamic.principalMapping.policy.ref}, ${dynamic.principalMapping.policy.revision},
						clock_timestamp()-interval '1 second')`;
			}
			const { projection, registrationKey } = await confirmedInstall();
			if (scenario === "different") {
				const registration = connection.receipts.get(registrationKey) as Record<
					string,
					unknown
				>;
				connection.receipts.set(registrationKey, {
					...registration,
					principalId: "principal-b",
				});
			}
			expect(await tick()).toBe(1);
			expect(await confirmState(projection.authorizationId)).toEqual([
				{
					pins: scenario === "different" ? 1 : 0,
					receipts: 0,
					status: "revoked",
					commands:
						"confirm:rejected,confirm_binding_readback:rejected,revoke:pending",
				},
			]);
			const [phase] =
				await client`select id from platform.connection_installation_commands
				where authorization_id=${projection.authorizationId} and command='confirm_binding_readback'`;
			expect(phase).toBeDefined();
			const candidateRecord = createHash("sha256")
				.update(phase?.id as string)
				.digest("hex");
			expect(await readdir(join(hostOAuthRoot(), "records"))).not.toContain(
				`install-confirm-candidate-${candidateRecord}.json`,
			);
			expect(connection.requests.map(({ method }) => method)).toEqual([
				"POST",
				"GET",
			]);
		},
		confirmTimeout,
	);

	// #4309 S1: Connection's explicit UNKNOWN is a non-KNOWN answer (§13.5.1
	// item 2) and is refused; a failed read is no answer and stays unknown.
	it(
		"revokes the original key when Connection answers UNKNOWN for it",
		async () => {
			const { projection, registrationKey } = await confirmedInstall();
			connection.receipts.delete(registrationKey);
			expect(await tick()).toBe(1);
			expect(await confirmState(projection.authorizationId)).toEqual([
				{
					pins: 0,
					receipts: 0,
					status: "revoked",
					commands:
						"confirm:rejected,confirm_binding_readback:rejected,revoke:pending",
				},
			]);
			expect(connection.requests.map(({ method }) => method)).toEqual([
				"POST",
				"GET",
			]);
		},
		confirmTimeout,
	);

	it(
		"keeps the phase unknown without a revoke when the EP-1060 read fails",
		async () => {
			const { projection, registrationKey } = await confirmedInstall();
			const known = connection.receipts.get(registrationKey) as Record<
				string,
				unknown
			>;
			connection.receipts.set(registrationKey, {
				...known,
				principalId: "principal-a",
			});
			connection.loseGet = true;
			expect(await tick()).toBe(1);
			expect(await confirmState(projection.authorizationId)).toEqual([
				{
					pins: 0,
					receipts: 0,
					status: "confirmed",
					commands: "confirm:unknown,confirm_binding_readback:unknown",
				},
			]);
			expect(connection.requests.map(({ method }) => method)).toEqual([
				"POST",
				"GET",
			]);
		},
		confirmTimeout,
	);

	it(
		"keeps a would-be reject unknown when the claim changes during the EP-1060 read",
		async () => {
			const { projection } = await confirmedInstall();
			let phaseReadbacks = 0;
			readbackHook = async (request) => {
				if (
					request.command?.command === "confirm_binding_readback" &&
					++phaseReadbacks === 2
				)
					await client`update platform.session_sandbox_allocations set resource_fence=resource_fence+1 where conversation_id='conversation-a'`;
			};
			await tick();
			expect(phaseReadbacks).toBe(2);
			expect(await confirmState(projection.authorizationId)).toEqual([
				{
					pins: 0,
					receipts: 0,
					status: "confirmed",
					commands: "confirm:unknown,confirm_binding_readback:unknown",
				},
			]);
			// No compensation was queued from a read the claim no longer held.
			expect(connection.requests.map(({ method }) => method)).toEqual([
				"POST",
				"GET",
			]);
		},
		confirmTimeout,
	);

	it("recovers the original consumed begin after the callback mapping CAS fails", async () => {
		const projection = await begin();
		expect(await tick()).toBe(1);
		await firstBeginWithoutMapping();
		const [unmapped] = await client`
			select a.binding->'callback' as callback, c.status from platform.connection_installation_authorizations a
			join platform.connection_installation_commands c on c.authorization_id=a.id
			where a.id=${projection.authorizationId} and c.command='begin'`;
		expect(unmapped).toMatchObject({ callback: null, status: "unknown" });
		expect(await status(projection.authorizationId)).not.toHaveProperty(
			"authorizationUrl",
		);
		expect(await tick()).toBe(1);
		const recovered = await status(projection.authorizationId);
		expect(recovered).toHaveProperty(
			"authorizationUrl",
			expect.stringMatching(/^https:\/\/connection\.test\/oauth\/authorize\?/),
		);
		const [mapped] = await client`
			select a.binding->'callback' as callback, c.status from platform.connection_installation_authorizations a
			join platform.connection_installation_commands c on c.authorization_id=a.id
			where a.id=${projection.authorizationId} and c.command='begin'`;
		expect(mapped).toMatchObject({
			callback: { stateHash: expect.stringMatching(/^[0-9a-f]{64}$/) },
			status: "completed",
		});
		expect(readbacks).toContain("command:begin_status");
		expect(supplyCalls).toBe(1);
		expect(decryptCalls).toBe(1);
		expect(connection.requests.map(({ method }) => method)).toEqual(["POST"]);
		expect(await tick()).toBe(0);
	});

	// PR-Agent on #4206: after a Host restart the in-memory supply slot is gone, so
	// begin_status could only answer conflict for a consumed first begin.
	it("recovers the original consumed begin read-only after the Host restarts", async () => {
		const projection = await begin();
		expect(await tick()).toBe(1);
		await firstBeginWithoutMapping();
		const [lost] = await client`
			select a.binding->'callback' as callback, c.status from platform.connection_installation_authorizations a
			join platform.connection_installation_commands c on c.authorization_id=a.id
			where a.id=${projection.authorizationId} and c.command='begin'`;
		expect(lost).toMatchObject({ callback: null, status: "unknown" });
		await restartHost();
		expect(await status(projection.authorizationId)).not.toHaveProperty(
			"authorizationUrl",
		);
		readbacks.length = 0;
		expect(await tick()).toBe(1);
		const recovered = await status(projection.authorizationId);
		expect(recovered).toHaveProperty(
			"authorizationUrl",
			expect.stringMatching(/^https:\/\/connection\.test\/oauth\/authorize\?/),
		);
		const [mapped] = await client`
			select c.status, (select status from platform.connection_installation_commands
				where authorization_id=a.id and command='begin_status') as begin_status
			from platform.connection_installation_authorizations a
			join platform.connection_installation_commands c on c.authorization_id=a.id
			where a.id=${projection.authorizationId} and c.command='begin'`;
		expect(mapped).toEqual({ status: "completed", begin_status: "completed" });
		// Read-only: the restarted Host checked the original supply and the command, and
		// neither the supply nor Connection was contacted again.
		expect(readbacks).toEqual(["supply:supply", "command:begin_status"]);
		expect(supplyCalls).toBe(1);
		expect(decryptCalls).toBe(1);
		expect(connection.requests.map(({ method }) => method)).toEqual(["POST"]);
		expect(await tick()).toBe(0);
	});

	it("keeps the link closed after a Host restart once the original supply no longer holds", async () => {
		const projection = await begin();
		expect(await tick()).toBe(1);
		await firstBeginWithoutMapping();
		await restartHost();
		expect(await status(projection.authorizationId)).not.toHaveProperty(
			"authorizationUrl",
		);
		// The original supply attempt stops being confirmable while the restarted Host
		// reads it back; the begin_status command itself was signed and sent.
		readbackHook = async (request) => {
			if (request.purpose === "supply")
				await client`update platform.connection_manual_installations set supply_state='unknown'
					where authorization_id=${projection.authorizationId}`;
		};
		readbacks.length = 0;
		await tick();
		expect(readbacks).toEqual(["supply:supply"]);
		// The install is closed for its user; no link is returned or mapped.
		await expect(status(projection.authorizationId)).rejects.toMatchObject({
			code: "denied",
		});
		const [row] = await client`
			select a.binding->'callback' as callback, c.status from platform.connection_installation_authorizations a
			join platform.connection_installation_commands c on c.authorization_id=a.id
			where a.id=${projection.authorizationId} and c.command='begin'`;
		expect(row).toMatchObject({ callback: null, status: "unknown" });
		expect(supplyCalls).toBe(1);
		expect(connection.requests.map(({ method }) => method)).toEqual(["POST"]);
	});

	it.each(["after_host", "before_host"] as const)(
		"checks only the original supply metadata when delivery confirmation is lost %s",
		async (failure) => {
			loseSupply = failure;
			const projection = await begin();
			expect(await tick()).toBe(1);
			const [original] = await client`
				select m.supply_state, m.registration_state, m.supply_attempt_id, m.registration_key,
					c.id as prepare_id, c.status, c.delivery_digest
				from platform.connection_manual_installations m
				join platform.connection_installation_commands c using (authorization_id)
				where authorization_id=${projection.authorizationId} and c.command='prepare'`;
			expect(original).toMatchObject({
				supply_state: "unknown",
				registration_state: "pending",
				status: "unknown",
				delivery_digest: null,
			});
			expect(await tick()).toBe(0);
			expect(supplyCalls).toBe(1);
			expect(decryptCalls).toBe(1);
			expect(connection.requests).toEqual([]);

			loseSupply = undefined;
			expect(await status(projection.authorizationId)).toMatchObject({
				status: "unknown",
			});
			expect(await tick()).toBe(1);
			expect(readbacks).toContain("command:supply_status");
			expect(supplyCalls).toBe(1);
			expect(decryptCalls).toBe(1);
			expect(connection.requests).toEqual([]);
			const [checked] = await client`
				select m.supply_state, m.registration_state, m.supply_attempt_id, m.registration_key,
					c.id as prepare_id, c.status
				from platform.connection_manual_installations m
				join platform.connection_installation_commands c using (authorization_id)
				where authorization_id=${projection.authorizationId} and c.command='prepare'`;
			expect(checked).toMatchObject({
				supply_state: failure === "after_host" ? "confirmed" : "unknown",
				registration_state: "pending",
				supply_attempt_id: original?.supply_attempt_id,
				registration_key: original?.registration_key,
				prepare_id: original?.prepare_id,
				status: failure === "after_host" ? "pending" : "unknown",
			});
			expect(await tick()).toBe(failure === "after_host" ? 1 : 0);
			expect(connection.requests.map(({ method }) => method)).toEqual(
				failure === "after_host" ? ["POST"] : [],
			);
			if (failure === "after_host")
				expect(connection.requests[0]?.key).toBe(original?.registration_key);
			expect(supplyCalls).toBe(1);
			expect(decryptCalls).toBe(1);
			await noCredentialStored();
		},
	);

	it("keeps a lost POST unknown and verifies only by GET of the original key", async () => {
		connection.losePost = true;
		const projection = await begin();
		await tick();
		expect(connection.requests.map((request) => request.method)).toEqual([
			"POST",
		]);
		const [lost] =
			await client`select registration_state, registration_key from platform.connection_manual_installations where authorization_id=${projection.authorizationId}`;
		expect(lost?.registration_state).toBe("unknown");
		expect(await status(projection.authorizationId)).toMatchObject({
			status: "unknown",
		});
		connection.losePost = false;
		await tick();
		expect(connection.requests.map((request) => request.method)).toEqual([
			"POST",
			"GET",
		]);
		expect(connection.requests[1]?.path).toBe(
			`/connection/v1/agents/connection-agent-a/oauth-clients/${encodeURIComponent(lost?.registration_key as string)}`,
		);
		const [row] =
			await client`select registration_state from platform.connection_manual_installations where authorization_id=${projection.authorizationId}`;
		expect(row?.registration_state).toBe("registered");
		expect(supplyCalls).toBe(1);
		expect(decryptCalls).toBe(1);
		await noCredentialStored();
	});

	it("never installs against another user's Host binding", async () => {
		await begin("bob", "bob");
		expect(await tick(["execution-bob"])).toBe(1);
		expect(connection.requests).toEqual([]);
		const [command] =
			await client`select status from platform.connection_installation_commands`;
		expect(command?.status).toBe("unknown");
	});

	it("rejects the supply when the Session resource fence changes after the template is fixed", async () => {
		const projection = await begin();
		readbackHook = async (request) => {
			if (request.purpose === "supply_delivery")
				await client`update platform.session_sandbox_allocations set resource_fence=resource_fence+1 where conversation_id='conversation-a'`;
		};
		await tick();
		expect(connection.requests).toEqual([]);
		const [row] =
			await client`select registration_state, supply_state, configuration from platform.connection_manual_installations where authorization_id=${projection.authorizationId}`;
		expect(row).toMatchObject({
			registration_state: "pending",
			configuration: null,
		});
		expect(row?.supply_state).not.toBe("confirmed");
	});

	it("compensates only the originating attempt with DELETE of its original key", async () => {
		// Another installation already pinned a different actual Consumer for this association.
		const other = await begin();
		await client`update platform.connection_manual_installations set consumer_id='consumer-other' where authorization_id=${other.authorizationId}`;
		await client`update platform.connection_installation_commands set status='rejected' where authorization_id=${other.authorizationId}`;
		const projection = await begin();
		await tick();
		const [registered] =
			await client`select registration_key, registration_state, revoke_state from platform.connection_manual_installations where authorization_id=${projection.authorizationId}`;
		expect(registered).toMatchObject({
			registration_state: "closed",
			revoke_state: "pending",
		});
		await tick();
		expect(connection.requests.map((request) => request.method)).toEqual([
			"POST",
			"DELETE",
		]);
		expect(connection.requests[1]?.path).toBe(
			`/connection/v1/agents/connection-agent-a/oauth-clients/${encodeURIComponent(registered?.registration_key as string)}`,
		);
		const [row] =
			await client`select a.status, a.binding, m.revoke_state, m.supply_state from platform.connection_installation_authorizations a join platform.connection_manual_installations m on m.authorization_id=a.id where a.id=${projection.authorizationId}`;
		expect(row).toMatchObject({
			status: "revoked",
			revoke_state: "revoked",
			supply_state: "closed",
		});
		expect(
			((row as { binding: unknown }).binding as { authorizationUrl?: string })
				.authorizationUrl,
		).toBeUndefined();
		// Nothing is retried after the compensation.
		expect(await tick()).toBe(0);
		expect(connection.requests).toHaveLength(2);
		await noCredentialStored();
	});

	it.each(["unbind", "replace"] as const)(
		"commits %s before first supply without rolling back unrelated writes",
		async (operation) => {
			const projection = await begin();
			const otherAgent = `unrelated-${operation}`;
			await seedAgent(otherAgent);
			const otherCredential = `conn_consumer_${randomBytes(24).toString("base64url")}`;
			const save = (
				agentId: string,
				serviceCredential: string,
				expectedRevision: number | null,
			) => ({
				agentId,
				ownerId: "owner",
				connectionAgentId: `connection-${agentId}`,
				credentialFingerprint:
					connectionServiceCredentialFingerprintV1(serviceCredential),
				expectedRevision,
				encrypt: (
					binding: Parameters<
						typeof connectionServiceCredentialSecretInputV1
					>[0],
				) =>
					encryptor.encrypt(
						connectionServiceCredentialSecretInputV1(
							binding,
							serviceCredential,
							new Date().toISOString(),
						),
					),
			});
			const changed = await associations.execute(async (tx) => {
				await tx.saveManual(save(otherAgent, otherCredential, null));
				return operation === "unbind"
					? tx.deleteManual("agent-a", 1)
					: tx.saveManual(save("agent-a", credential, 1));
			});
			expect(changed).toBe(operation === "unbind" ? true : 2);
			const [old] = await client`
				select a.status, m.template, m.registration_state, m.revoke_state
				from platform.connection_installation_authorizations a
				join platform.connection_manual_installations m on m.authorization_id=a.id
				where a.id=${projection.authorizationId}`;
			expect(old).toMatchObject({
				status: "revoked",
				template: null,
				registration_state: "closed",
				revoke_state: "not_required",
			});
			await expect(
				associations.execute((tx) => tx.current("agent-a")),
			).resolves.toEqual(
				operation === "unbind"
					? null
					: { source: "manual", associationRevision: 2 },
			);
			await expect(
				associations.execute((tx) => tx.current(otherAgent)),
			).resolves.toEqual({
				source: "manual",
				associationRevision: 1,
			});
			expect(await tick()).toBe(0);
			expect(connection.requests).toEqual([]);
			expect(decryptCalls).toBe(0);
		},
	);

	it("fences installs on unbind so no begin or link is produced afterwards", async () => {
		const projection = await begin();
		await tick();
		expect(connection.requests).toHaveLength(1);
		expect(
			await associations.execute((transaction) =>
				transaction.deleteManual("agent-a", 1),
			),
		).toBe(true);
		await tick();
		const [row] =
			await client`select a.status, a.binding, m.supply_state, m.revoke_state from platform.connection_installation_authorizations a join platform.connection_manual_installations m on m.authorization_id=a.id where a.id=${projection.authorizationId}`;
		expect(row).toMatchObject({
			status: "revoked",
			supply_state: "closed",
			revoke_state: "unknown",
		});
		expect(
			((row as { binding: unknown }).binding as { authorizationUrl?: string })
				.authorizationUrl,
		).toBeUndefined();
		// No DELETE without the retired credential: the original key stays for the owner.
		expect(connection.requests.map((request) => request.method)).toEqual([
			"POST",
		]);
	});

	// #4199 Host dynamic publication (§13.5.6 动态安装的同一 Host 发布,
	// 动态发布回执的字段, 动态安装的启用许可).
	const publicationContract = {
		serviceRef: "connection-mcp",
		contract: {
			...dynamic.publicationContract,
			serverInfo: { name: "connection", version: "1" },
			tools: [{ name: "search", succeededResultSchema: { type: "object" } }],
		},
		toolDeclarations: [
			{
				name: "search",
				description: "Search the connected service",
				inputSchema: { type: "object" },
			},
		],
	};
	async function withDynamicPublication(
		contract: NonNullable<typeof hostDynamicPublication>,
		run: () => Promise<void>,
	) {
		hostDynamicPublication = contract;
		await restartHost();
		try {
			await run();
		} finally {
			hostDynamicPublication = undefined;
			await restartHost();
		}
	}
	const conversationsRoot = () =>
		join(dataDirectory, "codex-driver.json.native", "conversations");
	async function dynamicDelivery(authorizationId: string) {
		const [row] =
			await client`select confirmation_revision from platform.connection_installation_authorizations where id=${authorizationId}`;
		return {
			ref: "connection-manual-install",
			revision: createHash("sha256")
				.update(
					JSON.stringify([
						authorizationId,
						row?.confirmation_revision as string,
					]),
				)
				.digest("hex"),
		};
	}
	const exportKey = (delivery: { ref: string; revision: string }) =>
		createHash("sha256")
			.update(JSON.stringify([delivery.ref, delivery.revision]))
			.digest("hex");
	async function readPrivateJson(path: string) {
		return JSON.parse(await readFile(path, "utf8"));
	}
	const exists = (path: string) =>
		readFile(path).then(
			() => true,
			() => false,
		);
	/** Exchanged and published with the approved contract; the permit is written. */
	async function permittedInstall() {
		const installed = await approvedInstall();
		expect(await tick()).toBe(1);
		return installed;
	}

	it(
		"reauthorizes the same Principal while the old overdue installation and release are unresolved",
		async () => {
			await withDynamicPublication(publicationContract, async () => {
				const old = await permittedInstall();
				const [pin] = await client`update platform.connection_principal_pins
					set verification_deadline=clock_timestamp()-interval '1 millisecond'
					where user_id='alice' returning id`;
				const admin = new PostgresConnectionPrincipalPinAdministrationV1({
					databaseUrl: database.databaseUrl,
					policy,
				});
				try {
					expect(
						await admin.requestRelease({
							pinId: pin?.id as string,
							expectedRuleRevision: 1,
							administratorId: "admin-1",
							reference:
								"https://github.com/AgoraIO-Extensions/agent-infra/issues/5282",
							requestId: "request-admin",
							traceId: "trace-admin",
						}),
					).toMatchObject({ outcome: "recorded", closed: 1 });
					connection.loseDelete = true;
					expect(await tick()).toBe(1);
					connection.loseDelete = false;
					expect(
						connection.requests
							.filter(({ method }) => method === "DELETE")
							.map(({ path }) => path),
					).toEqual([
						`/connection/v1/agents/connection-agent-a/oauth-clients/${old.registrationKey}`,
					]);

					await expect(
						dynamicReader().resolveInput(
							aliceExecution,
							new AbortController().signal,
						),
					).rejects.toThrow();
					const fresh = await permittedInstall();
					expect(fresh.registrationKey).not.toBe(old.registrationKey);
					expect(tokenRequests()).toHaveLength(2);
					await admin.sweep();
					const input = await dynamicReader().resolveInput(
						aliceExecution,
						new AbortController().signal,
					);
					expect(input).toMatchObject({
						instanceRef: (
							connection.receipts.get(fresh.registrationKey) as {
								instanceId: string;
							}
						).instanceId,
					});
					const [history] = await client`select a.status, m.revoke_state,
						c.status as revoke_command, p.principal_id, p.user_id,
						p.release_requested_at is not null as releasing, p.released_at is not null as released
						from platform.connection_installation_authorizations a
						join platform.connection_manual_installations m on m.authorization_id=a.id
						join platform.connection_installation_commands c on c.authorization_id=a.id and c.command='revoke'
						join platform.connection_principal_pins p on p.id=${pin?.id}
						where a.id=${old.projection.authorizationId}`;
					expect(history).toEqual({
						status: "revoked",
						revoke_state: "unknown",
						revoke_command: "unknown",
						principal_id: "principal-a",
						user_id: "alice",
						releasing: true,
						released: false,
					});
					expect(
						await admin.recordVerification({
							pinId: pin?.id as string,
							expectedRuleRevision: 2,
							administratorId: "admin-1",
							reference:
								"https://github.com/AgoraIO-Extensions/agent-infra/issues/5282",
							requestId: "request-mismatch",
							traceId: "trace-mismatch",
							result: "inconsistent",
						}),
					).toMatchObject({ outcome: "recorded", closed: 1 });
					expect(await refusal()).toBe("authorization_required");
					await expect(begin()).rejects.toMatchObject({ code: "pin_blocked" });
					expect(
						(
							await client`select verification_state, release_reason from
						platform.connection_principal_pins where id=${pin?.id}`
						)[0],
					).toEqual({
						verification_state: "mismatch",
						release_reason: "administrator",
					});
				} finally {
					await admin.close();
				}
			});
		},
		confirmTimeout * 2,
	);

	it(
		"publishes the exchange once from the pinned candidate and writes the permit from its evidence",
		async () => {
			await withDynamicPublication(publicationContract, async () => {
				const { projection, registrationKey } = await permittedInstall();
				const authorizationId = projection.authorizationId;
				expect((await confirmState(authorizationId))[0]).toEqual({
					pins: 1,
					receipts: 1,
					status: "confirmed",
					commands:
						"confirm:completed,confirm_binding_readback:completed,confirm_exchange:completed",
				});
				const delivery = await dynamicDelivery(authorizationId);
				const receiptPath = join(
					conversationsRoot(),
					"standard-mcp-oauth",
					"publications",
					`${exportKey(delivery)}.json`,
				);
				const receiptText = await readFile(receiptPath, "utf8");
				expect(receiptText).not.toContain("synthetic-access");
				const receipt = JSON.parse(receiptText);
				const instance = connection.receipts.get(registrationKey) as {
					instanceId: string;
				};
				expect(receipt).toMatchObject({
					schemaVersion: 1,
					authorizationId,
					principalMapping: "consistency-exception-v1",
					connectionPrincipalId: "principal-a",
					delivery,
					metadata: {
						principal: { kind: "user", id: "alice" },
						agentId: "agent-a",
						serviceRef: "connection-mcp",
						instanceRef: instance.instanceId,
						credentialRef: `oauth-${createHash("sha256").update(authorizationId).digest("hex")}`,
						contract: publicationContract.contract,
					},
				});
				// The private export is committed: lock released, token published.
				const source = join(
					conversationsRoot(),
					"standard-mcp-export",
					exportKey(delivery),
				);
				expect(await exists(join(source, ".publish.lock"))).toBe(false);
				const sidecar = await readPrivateJson(
					join(source, ".oauth-publication.json"),
				);
				const commitDigest = createHash("sha256")
					.update(
						JSON.stringify([
							sidecar.expected.delivery.ref,
							sidecar.expected.delivery.revision,
							sidecar.expected.materialKey,
							sidecar.expected.installationKey,
							sidecar.expected.metadataDigest,
						]),
					)
					.digest("hex");
				expect(
					await exists(
						join(source, "materials", `${sidecar.expected.materialKey}.token`),
					),
				).toBe(true);
				// §13.5.6: the permit binds that commit digest and min(expiresAt, notAfter).
				const [permit] = await client`
					select commit_digest, (extract(epoch from expires_at) * 1000)::bigint as expires_at
					from platform.connection_manual_install_permits where authorization_id=${authorizationId}`;
				expect(permit?.commit_digest).toBe(commitDigest);
				expect(Number(permit?.expires_at)).toBe(receipt.metadata.expiresAt);
				// The static reader refuses the marked receipt; only the dynamic
				// reader with the same mark admits it.
				const read = (principalMapping?: {
					kind: "consistency-exception-v1";
					connectionPrincipalId: string;
				}) =>
					readProtectedRuntimeOAuthPublication({
						dataDirectory,
						revision: JSON.stringify([delivery.ref, delivery.revision]),
						target:
							receipt.metadata &&
							({
								profile: {
									consumerId: receipt.metadata.consumerId,
									audience: receipt.metadata.audience,
									publicOrigin: receipt.metadata.issuer.replace(/\/$/, ""),
								},
								url: receipt.metadata.resource,
								configFingerprint: receipt.metadata.configFingerprint,
								source: receipt.metadata.source,
							} as never),
						clientId: receipt.clientId,
						configurationFingerprint: receipt.configurationFingerprint,
						transaction: {
							authorizationId,
							confirmationRevision: receipt.confirmationRevision,
							principal: receipt.metadata.principal,
							scope: receipt.scope,
							reference: receipt.reference,
						},
						...(principalMapping ? { principalMapping } : {}),
						assertCurrent: () => {},
					});
				await expect(read()).rejects.toThrow();
				await expect(
					read({
						kind: "consistency-exception-v1",
						connectionPrincipalId: "principal-b",
					}),
				).rejects.toThrow();
				expect(
					(
						await read({
							kind: "consistency-exception-v1",
							connectionPrincipalId: "principal-a",
						})
					)?.commit,
				).toEqual(sidecar.expected);
				// Exchanged and published once; nothing is resent or revoked.
				expect(await tick()).toBe(0);
				expect(tokenRequests()).toHaveLength(1);
				expect(
					connection.requests.filter(({ method }) => method === "DELETE"),
				).toEqual([]);
				await noCredentialStored();
			});
		},
		confirmTimeout * 2,
	);

	it(
		"exchanges nothing when the approved contract differs from the descriptor's",
		async () => {
			await withDynamicPublication(
				{
					...publicationContract,
					contract: { ...publicationContract.contract, revision: "2" },
				},
				async () => {
					const { projection, registrationKey } = await approvedInstall();
					await tick();
					expect(tokenRequests()).toEqual([]);
					await tick();
					expect(connection.requests.at(-1)).toMatchObject({
						method: "DELETE",
						path: `/connection/v1/agents/connection-agent-a/oauth-clients/${encodeURIComponent(registrationKey)}`,
					});
					const [permits] =
						await client`select count(*)::int as n from platform.connection_manual_install_permits where authorization_id=${projection.authorizationId}`;
					expect(permits?.n).toBe(0);
					const delivery = await dynamicDelivery(projection.authorizationId);
					expect(
						await exists(
							join(
								conversationsRoot(),
								"standard-mcp-oauth",
								"publications",
								`${exportKey(delivery)}.json`,
							),
						),
					).toBe(false);
				},
			);
		},
		confirmTimeout * 2,
	);

	// #4326 SHOULD S2 (§13.5.6 “refresh/revoke 开始前先持久封闭旧 publication”).
	async function revokePermitted() {
		const admin = new PostgresConnectionPrincipalPinAdministrationV1({
			databaseUrl: database.databaseUrl,
			policy,
		});
		try {
			const [pin] =
				await client`select id, rule_revision::int from platform.connection_principal_pins where user_id='alice'`;
			expect(
				await admin.recordVerification({
					pinId: pin?.id as string,
					expectedRuleRevision: pin?.rule_revision as number,
					administratorId: "admin-1",
					reference:
						"https://github.com/AgoraIO-Extensions/agent-infra/issues/4199",
					requestId: "request-admin",
					traceId: "trace-admin",
					result: "inconsistent",
				}),
			).toMatchObject({ outcome: "recorded", closed: 1 });
		} finally {
			await admin.close();
		}
	}
	async function hostPublicationState(authorizationId: string) {
		const key = await hostTransactionKey(authorizationId);
		return (
			await readPrivateJson(join(hostOAuthRoot(), "records", `${key}.json`))
		).publication?.state;
	}

	it(
		"seals the publication before the revoke DELETE and erases it once Connection confirms",
		async () => {
			await withDynamicPublication(publicationContract, async () => {
				const { projection } = await permittedInstall();
				const authorizationId = projection.authorizationId;
				expect(await hostPublicationState(authorizationId)).toBe("committed");
				const delivery = await dynamicDelivery(authorizationId);
				const source = join(
					conversationsRoot(),
					"standard-mcp-export",
					exportKey(delivery),
				);
				const sidecar = await readPrivateJson(
					join(source, ".oauth-publication.json"),
				);
				const exported = join(
					source,
					"materials",
					`${sidecar.expected.materialKey}.token`,
				);
				await revokePermitted();
				let atDelete: unknown;
				deleteHook = async () => {
					atDelete = await hostPublicationState(authorizationId);
				};
				expect(await tick()).toBe(1);
				// Closed before Connection saw the DELETE, not after its answer.
				expect(atDelete).toBe("pending");
				const [row] =
					await client`select revoke_state from platform.connection_manual_installations where authorization_id=${authorizationId}`;
				expect(row?.revoke_state).toBe("revoked");
				expect(await exists(exported)).toBe(false);
				expect(await hostMaterials(authorizationId)).toEqual([]);
				expect(await hostPublicationState(authorizationId)).toBe("pending");
			});
		},
		confirmTimeout * 2,
	);

	it(
		"keeps the publication sealed and its copies when the DELETE answer is lost",
		async () => {
			await withDynamicPublication(publicationContract, async () => {
				const { projection } = await permittedInstall();
				const authorizationId = projection.authorizationId;
				const delivery = await dynamicDelivery(authorizationId);
				const source = join(
					conversationsRoot(),
					"standard-mcp-export",
					exportKey(delivery),
				);
				const sidecar = await readPrivateJson(
					join(source, ".oauth-publication.json"),
				);
				await revokePermitted();
				connection.loseDelete = true;
				expect(await tick()).toBe(1);
				const [row] =
					await client`select revoke_state from platform.connection_manual_installations where authorization_id=${authorizationId}`;
				expect(row?.revoke_state).toBe("unknown");
				// Sealed, never reopened, and nothing claims the remote revoke.
				expect(await hostPublicationState(authorizationId)).toBe("pending");
				expect(
					await exists(
						join(source, "materials", `${sidecar.expected.materialKey}.token`),
					),
				).toBe(true);
				expect(await hostMaterials(authorizationId)).toContain("access");
			});
		},
		confirmTimeout * 2,
	);

	// #4333 §13.5.6 动态安装的 reader 与可见起点 (ADR-0048).
	const aliceExecution = {
		agentId: "agent-a",
		conversationId: "conversation-a",
		sessionGeneration: 1,
		executionId: "execution-a",
	};
	function dynamicReader() {
		const reader =
			receiver?.status === "available" ? receiver.dynamicReader : undefined;
		if (!reader) throw new Error("no dynamic reader");
		return reader;
	}
	async function refusal(reference = aliceExecution) {
		try {
			await dynamicReader().resolveInput(
				reference,
				new AbortController().signal,
			);
		} catch (error) {
			expect(String(error)).not.toContain("synthetic-access");
			return (error as { reason?: string }).reason;
		}
		throw new Error("resolved");
	}
	const permitReadbacks = () =>
		readbacks.filter((entry) => entry.startsWith("permit:"));

	it.each([
		{ source: "acceptance", submitted: null, accepted: "host-a" },
		{ source: "submission", submitted: "host-a", accepted: null },
	])(
		"uses the original Host from $source after the Execution ends to install and serve the same Session retry",
		async ({ submitted, accepted }) => {
			await withDynamicPublication(publicationContract, async () => {
				await client`update platform.conversation_executions set status='completed',original_submit_host_session_ref=${submitted},accepted_original_host_session_ref=${accepted} where execution_id='execution-a'`;
				await client`update platform.outbox_items set status='succeeded',lease_owner=null,lease_expires_at=null where id='item-a'`;
				const installed = await permittedInstall();
				expect(tokenRequests()).toHaveLength(1);
				const [original] =
					await client`select status from platform.conversation_executions where execution_id='execution-a'`;
				expect(original?.status).toBe("completed");
				// A later business Turn is independently accepted; it does not renew the installation.
				await client`insert into platform.conversation_executions(execution_id,conversation_id,agent_id,actor_id,channel_id,turn_id,status,session_generation,authorization_revision,runtime_submit_protocol,original_operation_digest,original_submit_host_session_ref,execution_source,relay_key_purpose,relay_key_subject_id,relay_key_id,relay_key_version,delivery_fence,sandbox_id,created_at)
    select 'execution-next',conversation_id,agent_id,actor_id,channel_id,'turn-next','processing',session_generation,authorization_revision,runtime_submit_protocol,original_operation_digest,'host-a',execution_source,relay_key_purpose,relay_key_subject_id,relay_key_id,relay_key_version,delivery_fence,sandbox_id,now() from platform.conversation_executions where execution_id='execution-a'`;
				await client`insert into platform.task_authorization_records(id,execution_id,boundary) select 'task-next','execution-next',boundary from platform.task_authorization_records where execution_id='execution-a'`;
				await client`insert into platform.outbox_items(id,scope_type,scope_id,operation,payload,status,lease_owner,lease_expires_at,delivery_fence,trace_id) values ('item-next','conversation','conversation-a','conversation.turn.submit.v1',${client.json({ executionId: "execution-next" })},'processing','worker-next',now()+interval '1 minute',3,'trace')`;
				try {
					const before = await status(installed.projection.authorizationId);
					const material = await dynamicReader().resolveInput(
						{ ...aliceExecution, executionId: "execution-next" },
						new AbortController().signal,
					);
					expect(material).toMatchObject({ serviceRef: "connection-mcp" });
					expect(
						(await status(installed.projection.authorizationId)).expiresAt,
					).toBe(before.expiresAt);
					expect(tokenRequests()).toHaveLength(1);
					const [turns] =
						await client`select count(*)::int as n from platform.outbox_items where payload->>'executionId'='execution-a'`;
					expect(turns?.n).toBe(1);
					await noCredentialStored();
				} finally {
					await client`delete from platform.outbox_items where id='item-next'`;
					await client`delete from platform.task_authorization_records where id='task-next'`;
					await client`delete from platform.conversation_executions where execution_id='execution-next'`;
				}
			});
		},
		confirmTimeout * 2,
	);

	it.each([null, "other-host"])(
		"refuses a first-turn installation when its accepted Host is %s",
		async (accepted) => {
			await client`update platform.conversation_executions set status='completed',original_submit_host_session_ref=null,accepted_original_host_session_ref=${accepted} where execution_id='execution-a'`;
			await expect(begin()).rejects.toMatchObject({ code: "denied" });
		},
	);

	it(
		"reads a permitted installation only through its permit, before and after the material",
		async () => {
			await withDynamicPublication(publicationContract, async () => {
				const { registrationKey } = await permittedInstall();
				readbacks.length = 0;
				const requests = connection.requests.length;
				const input = (await dynamicReader().resolveInput(
					aliceExecution,
					new AbortController().signal,
				)) as Record<string, unknown>;
				expect(String(input.token)).toMatch(/^synthetic-access-/);
				expect(input).toMatchObject({
					serviceRef: "connection-mcp",
					instanceRef: (
						connection.receipts.get(registrationKey) as { instanceId: string }
					).instanceId,
					contract: publicationContract.contract,
				});
				// Two permit reads around the material; no Connection request.
				expect(permitReadbacks()).toEqual(["permit:supply", "permit:supply"]);
				expect(connection.requests).toHaveLength(requests);
			});
		},
		confirmTimeout * 2,
	);

	it(
		"hands the Codex Driver the contract's declarations, then this session's target and input",
		async () => {
			await withDynamicPublication(publicationContract, async () => {
				const driverInput = codexDynamicConnectionClientForReaderV1(
					dynamicReader(),
				);
				if (!driverInput) throw new Error("no declarations");
				expect(driverInput.declared).toEqual({
					contract: {
						ref: publicationContract.contract.ref,
						revision: publicationContract.contract.revision,
					},
					tools: publicationContract.toolDeclarations,
				});
				const beforeRequests = connection.requests.length;
				readbacks.length = 0;
				// Before authorization the target is refused; nothing reaches Connection.
				const before = await driverInput
					.resolveTarget(aliceExecution, new AbortController().signal)
					.then(
						() => undefined,
						(error: { name?: string; reason?: string }) => error,
					);
				expect(before).toMatchObject({
					name: "DynamicConnectionRefusalV1",
					reason: "authorization_required",
				});
				expect(permitReadbacks()).toEqual([]);
				expect(connection.requests).toHaveLength(beforeRequests);
				await permittedInstall();
				const requests = connection.requests.length;
				const target = await driverInput.resolveTarget(
					aliceExecution,
					new AbortController().signal,
				);
				expect(target).toMatchObject({ status: "available" });
				const input = (await driverInput.resolveInput(
					aliceExecution,
					new AbortController().signal,
				)) as { resource?: string; contract?: unknown };
				expect(input.resource).toBe(target.url);
				expect(input.contract).toEqual(publicationContract.contract);
				expect(connection.requests).toHaveLength(requests);
			});
		},
		confirmTimeout * 2,
	);

	it(
		"requires authorization without an installation, for another session or Agent, and once revoked",
		async () => {
			await withDynamicPublication(publicationContract, async () => {
				readbacks.length = 0;
				expect(await refusal()).toBe("authorization_required");
				expect(permitReadbacks()).toEqual([]);
				await permittedInstall();
				readbacks.length = 0;
				expect(
					await refusal({
						...aliceExecution,
						conversationId: "conversation-x",
					}),
				).toBe("authorization_required");
				expect(await refusal({ ...aliceExecution, agentId: "agent-b" })).toBe(
					"authorization_required",
				);
				// Another user's Execution has no original binding on this Host.
				expect(
					await refusal({ ...aliceExecution, executionId: "execution-bob" }),
				).toBe("unavailable");
				expect(permitReadbacks()).toEqual([]);
				await revokePermitted();
				expect(await tick()).toBe(1);
				expect(await refusal()).toBe("authorization_required");
				expect(permitReadbacks()).toEqual([]);
			});
		},
		confirmTimeout * 2,
	);

	it(
		"refuses an expired, unavailable or late-denied permit and never retries",
		async () => {
			await withDynamicPublication(publicationContract, async () => {
				const { projection } = await permittedInstall();
				const authorizationId = projection.authorizationId;
				// The Platform readback is unavailable: refused once, never retried.
				readbacks.length = 0;
				readbackHook = async (request) => {
					if (request.purpose === "permit") throw new Error("unavailable");
				};
				expect(await refusal()).toBe("unavailable");
				expect(permitReadbacks()).toEqual(["permit:supply"]);
				// Denied on the second read, after the material was read.
				readbacks.length = 0;
				let reads = 0;
				readbackHook = async (request) => {
					if (request.purpose === "permit" && ++reads === 2)
						await client`update platform.connection_installation_authorizations set status='revoked' where id=${authorizationId}`;
				};
				expect(await refusal()).toBe("authorization_required");
				expect(permitReadbacks()).toEqual(["permit:supply", "permit:supply"]);
				readbackHook = undefined;
				await client`update platform.connection_installation_authorizations set status='confirmed' where id=${authorizationId}`;
				// An expired permit is denied at the database clock.
				await client`update platform.connection_manual_install_permits set expires_at=clock_timestamp()-interval '1 second'
					where authorization_id=${authorizationId}`;
				readbacks.length = 0;
				expect(await refusal()).toBe("authorization_required");
				expect(permitReadbacks()).toEqual(["permit:supply"]);
			});
		},
		confirmTimeout * 2,
	);

	it(
		"refuses a local publication that is no longer committed",
		async () => {
			await withDynamicPublication(publicationContract, async () => {
				const { projection } = await permittedInstall();
				const delivery = await dynamicDelivery(projection.authorizationId);
				const lock = join(
					conversationsRoot(),
					"standard-mcp-export",
					exportKey(delivery),
					".publish.lock",
				);
				await writeFile(lock, "", { mode: 0o600 });
				try {
					expect(await refusal()).toBe("authorization_required");
				} finally {
					await rm(lock, { force: true });
				}
				// Committed again, the same installation reads back.
				expect(
					await dynamicReader().resolveInput(
						aliceExecution,
						new AbortController().signal,
					),
				).toBeDefined();
			});
		},
		confirmTimeout * 2,
	);

	// #4199 AC-3: bob's Session on agent-b runs on its own Session Host (Sandbox,
	// Pod, TLS identity, install token and private data directory). The Worker
	// drain is the same code over the same Store; a second drain instance only
	// carries that Host's local listener port.
	const bobExecution = {
		agentId: "agent-b",
		conversationId: "conversation-pb",
		sessionGeneration: 1,
		executionId: "execution-pb",
	};
	async function startSecondHost() {
		const [allocation] =
			await client`select sandbox_id, resource_observation from platform.session_sandbox_allocations where conversation_id='conversation-pb'`;
		const sandbox = allocation?.sandbox_id as string;
		const podUid = (
			(allocation as { resource_observation: unknown })
				.resource_observation as {
				resources: { kind: string; uid: string }[];
			}
		).resources.find((resource) => resource.kind === "Pod")?.uid as string;
		const tls = await runtimeTlsFixture({
			dnsNames: [`sandbox-${sandbox}.${namespace}.svc`],
		});
		const port = await freePort();
		const origin = `https://sandbox-${sandbox}.${namespace}.svc:${port}/`;
		const directory = await realpath(
			await mkdtemp(join(tmpdir(), "manual-install-host-b-")),
		);
		let path = directory;
		for (const part of [
			"codex-driver.json.native",
			"conversations",
			"standard-mcp-oauth",
			"tls",
		]) {
			path = join(path, part);
			await mkdir(path, { mode: 0o700 });
		}
		const installToken = sessionSandboxConnectionInstallTokenV1(
			deploymentServiceToken,
			namespace,
			sandbox,
		);
		const callback = randomBytes(32).toString("base64url");
		await writePrivate(path, "server.crt", tls.cert);
		await writePrivate(path, "server.key", tls.key);
		await writePrivate(path, "callback.auth", callback);
		await writePrivate(path, "install.auth", installToken);
		await writePrivate(path, "worker-ca.crt", workerTls.ca);
		const original = (reference: HostReference) => {
			if (reference.executionId !== bobExecution.executionId)
				throw new Error("denied");
		};
		const assembly = await prepareConnectionInstallReceiverV1({
			environment: {
				AGENT_INFRA_RUNTIME_CONNECTION_INSTALL_RECEIVER: "v1",
				AGENT_INFRA_RUNTIME_CONNECTION_INSTALL_ORIGIN: origin,
				AGENT_INFRA_RUNTIME_CONNECTION_INSTALL_WORKER_ORIGIN: workerOrigin,
				AGENT_INFRA_RUNTIME_CONNECTION_INSTALL_SYSTEM_ACCESS:
					JSON.stringify(system),
				AGENT_INFRA_RUNTIME_CONNECTION_INSTALL_SYSTEM_ACCESS_APPROVAL:
					JSON.stringify(approval),
				AGENT_INFRA_RUNTIME_CONNECTION_INSTALL_CLIENT_NAME: "Agent Infra",
				AGENT_INFRA_RUNTIME_NAMESPACE: namespace,
				AGENT_INFRA_RUNTIME_POD_NAME: `sandbox-${sandbox}`,
				AGENT_INFRA_RUNTIME_POD_UID: podUid,
				AGENT_INFRA_RUNTIME_RESOURCE_FENCE: "1",
				AGENT_INFRA_RUNTIME_SANDBOX_ID: sandbox,
				AGENT_INFRA_RUNTIME_SESSION_GENERATION: "1",
				PORT: "3003",
			},
			dataDirectory: directory,
			agentId: "agent-b",
			workerId: "worker-a",
			key: grant.publicKey,
			keyId: signing.keyId,
			issuer: signing.issuer,
			serviceToken: randomBytes(32).toString("base64url"),
			// This Host's journal holds only bob's original Execution on host-pb.
			store: {
				resolveOriginalExecutionBinding: async (reference: HostReference) => {
					original(reference);
					return {
						principal: { kind: "user", id: "bob" },
						scope: {
							agentId: reference.agentId,
							conversationId: reference.conversationId,
							sessionGeneration: reference.sessionGeneration,
							executionId: reference.executionId,
						},
					};
				},
				assertOriginalExecutionBindingCurrent: original,
				resolveOriginalExecutionHostSessionRef: async (
					reference: HostReference,
				) => {
					original(reference);
					return "host-pb";
				},
				resolveInstallationSessionBinding: async (reference: HostReference) => {
					original(reference);
					return {
						principal: { kind: "user", id: "bob" },
						scope: {
							agentId: reference.agentId,
							conversationId: reference.conversationId,
							sessionGeneration: reference.sessionGeneration,
							executionId: reference.executionId,
						},
					};
				},
				assertInstallationSessionBindingCurrent: original,
				resolveInstallationSessionHostRef: async (reference: HostReference) => {
					original(reference);
					return "host-pb";
				},
			} as never,
			fetch: connectionFetch as never,
			dynamicPublication: publicationContract,
			readback: createConnectionInstallReadbackClientV1({
				origin: workerOrigin,
				ca: workerTls.ca,
				installToken,
				lookup,
			}),
		});
		if (assembly?.status !== "available")
			throw new Error("second receiver unavailable");
		const server = startConnectionInstallReceiverServerV1(assembly);
		await once(server, "listening");
		const drainB = createConnectionManualInstallationDrainV1({
			store: manual,
			decryptor,
			host: installHost.createConnectionInstallHostClientV1({
				ca: tls.ca,
				signing,
				lookup,
			}),
			systemAccess: system,
			approval,
			clientName: "Agent Infra",
			namespace,
			receiverPort: port,
			deploymentWorkerId: "worker-a",
			attemptOwner: "worker-a",
		});
		return {
			sandbox,
			podUid,
			directory,
			reader: assembly.dynamicReader,
			host: { origin, ca: tls.ca, callback },
			tick: () =>
				drainB.drain([bobExecution.executionId], new AbortController().signal),
			async close() {
				server.closeAllConnections();
				server.close();
				await once(server, "close");
				await assembly.close();
				await tls.cleanup();
				await rm(directory, { recursive: true, force: true });
			},
		};
	}
	const firstBeginRecord = (directory: string, authorizationId: string) =>
		join(
			directory,
			"codex-driver.json.native",
			"conversations",
			"standard-mcp-oauth",
			"records",
			`install-first-begin-${createHash("sha256").update(authorizationId).digest("hex")}.json`,
		);
	const publicationRecord = (
		directory: string,
		delivery: { ref: string; revision: string },
	) =>
		join(
			directory,
			"codex-driver.json.native",
			"conversations",
			"standard-mcp-oauth",
			"publications",
			`${exportKey(delivery)}.json`,
		);

	it(
		"installs two users' Sessions on two Agents independently, each received by its own Host (AC-3)",
		async () => {
			await withDynamicPublication(publicationContract, async () => {
				const hostB = await startSecondHost();
				try {
					const [projectionA, projectionB] = [
						await begin("alice", "a"),
						await begin("bob", "pb"),
					];
					const pairs = [
						{
							user: "alice",
							suffix: "a",
							agentId: "agent-a",
							connectionAgentId: "connection-agent-a",
							consumerId: "consumer-internal-a",
							secret: credential,
							principalId: "principal-a",
							authorizationId: projectionA.authorizationId,
							execution: aliceExecution,
							sandboxId,
							directory: dataDirectory,
							host: {
								origin: hostOrigin,
								ca: hostTls.ca,
								callback: callbackAuth,
							},
							reader: dynamicReader(),
							tick: () => tick(["execution-a"]),
						},
						{
							user: "bob",
							suffix: "pb",
							agentId: "agent-b",
							connectionAgentId: "connection-agent-b",
							consumerId: "consumer-internal-b",
							secret: credentialB,
							principalId: "principal-b",
							authorizationId: projectionB.authorizationId,
							execution: bobExecution,
							sandboxId: hostB.sandbox,
							directory: hostB.directory,
							host: hostB.host,
							reader: hostB.reader,
							tick: hostB.tick,
						},
					] as const;
					// Each stage runs for both before either goes on: supply and
					// registration, the first begin, the user's own OAuth and confirm,
					// then the exchange, publication and permit.
					for (const pair of pairs) expect(await pair.tick()).toBe(1);
					for (const pair of pairs) expect(await pair.tick()).toBe(1);
					for (const pair of pairs) {
						const bound = await status(pair.authorizationId, pair.user);
						expect(
							await deliverHostCallback(
								(bound as { authorizationUrl?: string }).authorizationUrl ?? "",
								pair.host,
							),
						).toBe(200);
						const [mapped] =
							await client`select binding->'callback'->>'stateHash' as hash from platform.connection_installation_authorizations where id=${pair.authorizationId}`;
						const claimed = await use.callback.claim({
							stateHash: mapped?.hash as string,
							now: Date.now(),
						});
						expect(
							await use.callback.settle({
								stateHash: mapped?.hash as string,
								attemptId: claimed?.attemptId as string,
								now: Date.now(),
								status: "delivered",
							}),
						).toBe(true);
						expect(
							await use.executeInstallation({
								userId: pair.user,
								identityRevision: "identity-r1",
								command: "confirm",
								authorizationId: pair.authorizationId,
								idempotencyKey: randomUUID(),
								requestId: "request",
								traceId: "trace",
							}),
						).toMatchObject({ status: "confirmed" });
					}
					const rows = await client`
						select m.authorization_id, m.user_id, m.agent_id, m.association_revision::int,
							m.connection_agent_id, m.registration_key, m.registration_key_hash,
							m.client_id, m.consumer_id, m.instance_id, m.supply_attempt_id,
							m.supply_state, m.registration_state, m.revoke_state, m.template,
							m.descriptor, m.descriptor_digest
						from platform.connection_manual_installations m
						where m.authorization_id in ${client([projectionA.authorizationId, projectionB.authorizationId])}`;
					const rowOf = (authorizationId: string) => {
						const row = rows.find(
							(candidate) => candidate.authorization_id === authorizationId,
						);
						if (!row) throw new Error("missing installation");
						return row;
					};
					// The user approved each installation in Connection as their own Principal.
					for (const pair of pairs) {
						const key = rowOf(pair.authorizationId).registration_key as string;
						connection.receipts.set(key, {
							...(connection.receipts.get(key) as Record<string, unknown>),
							principalId: pair.principalId,
						});
					}
					for (const pair of pairs) expect(await pair.tick()).toBe(1);

					const states = await client`
						select a.id, a.status, m.registration_state, m.supply_state, m.revoke_state
						from platform.connection_installation_authorizations a
						join platform.connection_manual_installations m on m.authorization_id=a.id`;
					expect(states).toHaveLength(2);
					const permits =
						await client`select id, authorization_id, commit_digest from platform.connection_manual_install_permits`;
					const pins =
						await client`select user_id, principal_id from platform.connection_principal_pins order by user_id`;
					expect(pins).toEqual([
						{ user_id: "alice", principal_id: "principal-a" },
						{ user_id: "bob", principal_id: "principal-b" },
					]);
					for (const [index, pair] of pairs.entries()) {
						const other = pairs[1 - index] as (typeof pairs)[number];
						const row = rowOf(pair.authorizationId);
						const template = row.template as {
							principal: { id: string };
							reference: { agentId: string; executionId: string };
							association: { connectionAgentId: string; revision: number };
							registration: { registrationKeyHash: string };
							target: {
								sandboxId: string;
								hostRef: string;
								runtimeOrigin: string;
							};
						};
						const registered = connection.receipts.get(
							row.registration_key as string,
						) as { clientId: string; instanceId: string; consumerId: string };
						// Store facts: user, Agent, association revision, safe key
						// reference, client and instance, all from this pair's own receipt.
						expect(row).toMatchObject({
							user_id: pair.user,
							agent_id: pair.agentId,
							association_revision: 1,
							connection_agent_id: pair.connectionAgentId,
							registration_key_hash: template.registration.registrationKeyHash,
							client_id: registered.clientId,
							consumer_id: pair.consumerId,
							instance_id: registered.instanceId,
						});
						expect(registered.consumerId).toBe(pair.consumerId);
						expect(
							states.find((state) => state.id === pair.authorizationId),
						).toMatchObject({
							status: "confirmed",
							registration_state: "registered",
							supply_state: "confirmed",
							revoke_state: "not_required",
						});
						// The template binds this user, Agent, association and Host target.
						expect(template).toMatchObject({
							principal: { id: pair.user },
							reference: {
								agentId: pair.agentId,
								executionId: pair.execution.executionId,
							},
							association: {
								connectionAgentId: pair.connectionAgentId,
								revision: 1,
							},
							target: {
								sandboxId: pair.sandboxId,
								hostRef: `host-${pair.suffix}`,
								runtimeOrigin: pair.host.origin,
							},
						});
						// Registration went to this Agent's Connection Agent with its own
						// service credential and this installation's key, once.
						expect(
							connection.requests.filter(
								(request) =>
									request.method === "POST" &&
									request.key === row.registration_key,
							),
						).toEqual([
							{
								method: "POST",
								path: `/connection/v1/agents/${pair.connectionAgentId}/oauth-clients`,
								key: row.registration_key,
								bearer: `Bearer ${pair.secret}`,
							},
						]);
						// Host receipt: only this pair's Host consumed its first begin
						// with the Store's descriptor and committed its publication.
						const consumption = JSON.parse(
							await readFile(
								firstBeginRecord(pair.directory, pair.authorizationId),
								"utf8",
							),
						);
						expect(consumption.descriptor).toEqual(row.descriptor);
						expect(consumption.descriptorDigest).toBe(row.descriptor_digest);
						expect(
							await exists(
								firstBeginRecord(other.directory, pair.authorizationId),
							),
						).toBe(false);
						const delivery = await dynamicDelivery(pair.authorizationId);
						const publication = JSON.parse(
							await readFile(
								publicationRecord(pair.directory, delivery),
								"utf8",
							),
						);
						expect(publication).toMatchObject({
							authorizationId: pair.authorizationId,
							clientId: registered.clientId,
							connectionPrincipalId: pair.principalId,
							metadata: {
								principal: { kind: "user", id: pair.user },
								agentId: pair.agentId,
								instanceRef: registered.instanceId,
							},
						});
						expect(
							await exists(publicationRecord(other.directory, delivery)),
						).toBe(false);
						expect(
							permits.filter(
								(permit) => permit.authorization_id === pair.authorizationId,
							),
						).toHaveLength(1);
						// Each Host reads only its own installation for its own Execution.
						const input = (await pair.reader?.resolveInput(
							pair.execution,
							new AbortController().signal,
						)) as { principal?: unknown; instanceRef?: string } | undefined;
						expect(input).toMatchObject({
							principal: { kind: "user", id: pair.user },
							instanceRef: registered.instanceId,
						});
						const crossed = await pair.reader
							?.resolveInput(other.execution, new AbortController().signal)
							.then(
								() => "resolved",
								(error: { reason?: string }) => error.reason,
							);
						expect(crossed).toBe("unavailable");
					}
					// The two installations share no client, instance, key or supply.
					for (const field of [
						"client_id",
						"instance_id",
						"registration_key",
						"registration_key_hash",
						"supply_attempt_id",
						"descriptor_digest",
					])
						expect(new Set(rows.map((row) => row[field])).size).toBe(2);
					expect(new Set(permits.map((permit) => permit.id)).size).toBe(2);
					expect(
						new Set(permits.map((permit) => permit.commit_digest)).size,
					).toBe(2);
					// One exchange per installation, nothing revoked, nothing resent.
					expect(tokenRequests()).toHaveLength(2);
					expect(
						connection.requests.filter(({ method }) => method === "DELETE"),
					).toEqual([]);
					for (const pair of pairs) expect(await pair.tick()).toBe(0);
					await noCredentialStored();
				} finally {
					await hostB.close();
				}
			});
		},
		confirmTimeout * 3,
	);
});
