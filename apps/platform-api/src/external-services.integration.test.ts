import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import {
	ExternalRuntimeResult,
	externalRuntimeResultStreamType,
} from "@agent-infra/contracts/pilot";
import {
	ExternalServiceStore,
	migratePlatformDatabase,
} from "@agent-infra/platform-store";
import {
	createRelayKeyEncryptorV1,
	createSecretEncryptorV1,
} from "@agent-infra/secret-store";
import { createWorkloadSecretKeyringDecryptorV1 } from "@agent-infra/secret-store/worker";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { PostgresPersonalRelayKeyStoreV1 } from "../../../packages/platform-store/src/personal-relay-key.js";
import { relayForAdmission } from "../../../packages/platform-store/src/personal-relay-selection.js";
import {
	openPostgresTestClient,
	startPostgresTestDatabase,
} from "../../../packages/platform-store/src/postgres-test.js";
import {
	currentRelayKeyVersionInTransaction,
	PostgresRelayKeyVersionStoreV1,
} from "../../../packages/platform-store/src/relay-key-versions.js";
import { streamCompletedResult } from "../../agents-anywhere-adapter/src/execution.js";
import { withExternalServiceClient } from "../../platform-worker/src/external-service-client.js";
import { createExternalServiceProbe } from "../../platform-worker/src/external-service-probe.js";

import { HttpProtocolError } from "./http/common.js";
import { registerExternalServiceRoutes } from "./http/external-service-routes.js";

const { publicKey, privateKey } = generateKeyPairSync("rsa", {
	modulusLength: 3072,
});
const publicDer = publicKey.export({ format: "der", type: "spki" });
const encryptionKeys = {
	schemaVersion: 1,
	activeWrappingKeyVersion: "test-key",
	keys: [
		{
			schemaVersion: 1,
			keyVersion: "test-key",
			wrappingAlgorithmVersion: "rsa-oaep-sha256:v1",
			publicKeySpkiDerBase64: publicDer.toString("base64"),
			publicKeyFingerprint: createHash("sha256")
				.update(publicDer)
				.digest("hex"),
			rsaModulusBits: 3072,
			status: "active",
		},
	],
} as const;
const encryptor = createSecretEncryptorV1({ encryptionKeys });
const relayEncryptor = createRelayKeyEncryptorV1({ encryptionKeys });
const decryptor = createWorkloadSecretKeyringDecryptorV1({
	keys: [
		{
			keyVersion: "test-key",
			privateKeyPkcs8DerBase64: privateKey
				.export({ format: "der", type: "pkcs8" })
				.toString("base64"),
		},
	],
});
async function provider(
	name: string,
	options: {
		credential?: string;
		echo?: "ref" | "displayName";
		manifest?: { instanceId: string; capabilities: string[] };
		responseBody?: () => string;
	} = {},
) {
	const credential = options.credential ?? randomUUID();
	const calls: string[] = [];
	let valid = true;
	let foreign = false;
	let extraRefs: string[] = [];
	let empty = false;
	let agentPurpose = "agent-default";
	let online = true;
	const server = createServer(async (req, res) => {
		calls.push(req.url ?? "");
		if (req.headers.authorization !== `Bearer ${credential}`) {
			res.writeHead(403).end();
			return;
		}
		res.setHeader("content-type", "application/json");
		if (options.responseBody) {
			res.end(options.responseBody());
			return;
		}
		if (req.url === "/.well-known/agent-infra-adapter") {
			res.end(
				JSON.stringify({
					schemaVersion: 1,
					instanceId: valid
						? (options.manifest?.instanceId ?? "relay")
						: "other",
					capabilities: options.manifest?.capabilities ?? [
						"model-authorization",
					],
				}),
			);
			return;
		}
		let raw = "";
		for await (const chunk of req) raw += chunk;
		const { subjectId, schemaVersion, purpose } = JSON.parse(raw);
		const versioned = req.url === "/v2/model-authorizations";
		const agentVersioned = req.url === "/v3/model-authorizations";
		if (versioned && schemaVersion !== 2) {
			res.writeHead(400).end();
			return;
		}
		if (
			agentVersioned &&
			(schemaVersion !== 3 || purpose !== "agent-default")
		) {
			res.writeHead(400).end();
			return;
		}
		if (req.url === "/v1/resources/query") {
			res.end(
				JSON.stringify({
					schemaVersion: 1,
					instanceId: options.manifest?.instanceId,
					subjectId: foreign ? "other-user" : subjectId,
					devices:
						subjectId === "employee"
							? [
									{
										ref: "device-1",
										displayName: "Mac",
										status: online ? "online" : "offline",
										runtimes: [
											{
												ref: "runtime-1",
												displayName: "Codex",
												status: online ? "available" : "unavailable",
												capabilities: ["execute", "resume"],
											},
										],
									},
								]
							: [],
				}),
			);
			return;
		}
		res.end(
			JSON.stringify({
				schemaVersion: agentVersioned ? 3 : versioned ? 2 : 1,
				instanceId: "relay",
				subjectId: foreign ? "other-user" : subjectId,
				...(agentVersioned ? { purpose: agentPurpose } : {}),
				items: empty
					? []
					: [
							{
								ref: name,
								displayName: name,
								...(versioned || agentVersioned
									? { version: `issuer-${name}-1` }
									: {}),
								...(options.echo ? { [options.echo]: credential } : {}),
							},
							...(versioned || agentVersioned
								? extraRefs.map((ref) => ({
										ref,
										displayName: ref,
										version: `v-${ref}`,
									}))
								: []),
						],
			}),
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string")
		throw Error("listener unavailable");
	return {
		credential,
		calls,
		origin: `https://${name}.example.test`,
		local: `http://127.0.0.1:${address.port}`,
		setAgentPurpose: (value: string) => {
			agentPurpose = value;
		},
		setExtraRefs: (refs: string[]) => {
			extraRefs = refs;
		},
		empty: (value: boolean) => {
			empty = value;
		},
		foreign: (value: boolean) => {
			foreign = value;
		},
		online: (value: boolean) => {
			online = value;
		},
		valid: (value: boolean) => {
			valid = value;
		},
		close: () =>
			new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			),
	};
}
function adminApp(store: ExternalServiceStore) {
	const app = new Hono();
	app.onError((error, c) =>
		error instanceof HttpProtocolError
			? c.json(error.body, error.status)
			: c.body(null, 500),
	);
	registerExternalServiceRoutes(
		app,
		{
			resolve: async (request) => {
				const admin = request.headers.get("cookie") === "fixture=admin";
				return {
					schemaVersion: 1,
					userId: admin ? "admin" : "employee",
					displayName: "tester",
					accountStatus: "active",
					organizationIds: [],
					roles: [admin ? "system_admin" : "employee"],
					authorizationRevision: "1",
				};
			},
			hydrateUsers: async () => [],
		},
		{
			store,
			encryptor,
		},
	);
	return app;
}
it("discovers only the current employee's devices and runtimes on a service without a model endpoint", async () => {
	const db = await startPostgresTestDatabase("external-runtime-directory");
	const store = new ExternalServiceStore(db.databaseUrl);
	const sql = openPostgresTestClient(db);
	const service = await provider("devices", {
		manifest: {
			instanceId: "workstations",
			capabilities: ["discovery", "execution"],
		},
	});
	const app = adminApp(store);
	const save = (modelEndpointId: string | null, expectedRevision: number) =>
		app.request("/api/v2/admin/external-services", {
			method: "POST",
			headers: { cookie: "fixture=admin", "content-type": "application/json" },
			body: JSON.stringify({
				id: "workstations",
				url: service.origin,
				credential: service.credential,
				expectedRevision,
				modelEndpointId,
			}),
		});
	const command = (action: "test" | "discover") =>
		app.request("/api/v2/admin/external-services/commands", {
			method: "POST",
			headers: { cookie: "fixture=admin", "content-type": "application/json" },
			body: JSON.stringify({ id: "workstations", revision: 1, action }),
		});
	const worker = createExternalServiceProbe(store, decryptor, (input, init) => {
		const url = new URL(String(input));
		expect(url.origin).toBe(service.origin);
		return fetch(new URL(url.pathname, service.local), init);
	});
	try {
		await migratePlatformDatabase({ databaseUrl: db.databaseUrl });
		expect((await save(null, 0)).status).toBe(200);
		const check = command("test");
		await vi.waitFor(async () => {
			await worker();
			expect(service.calls).toHaveLength(1);
		});
		expect(await (await check).json()).toMatchObject({
			revision: 1,
			manifest: {
				instanceId: "workstations",
				capabilities: ["discovery", "execution"],
			},
		});
		await store.change("workstations", 1, "enable", {
			actorId: "admin",
			traceId: "enable-directory",
		});
		const discoverModels = command("discover");
		await vi.waitFor(async () => {
			await worker();
			expect(service.calls).toHaveLength(2);
		});
		expect((await discoverModels).status).toBe(503);
		expect(
			service.calls.every(
				(path) => path === "/.well-known/agent-infra-adapter",
			),
		).toBe(true);
		expect((await save("another-endpoint", 1)).status).toBe(409);
		const targets = (cookie: string, extra = {}) =>
			app.request("/api/v2/me/external-runtime-targets", {
				method: "POST",
				headers: { cookie, "content-type": "application/json" },
				body: JSON.stringify({ id: "workstations", ...extra }),
			});
		expect(
			(await targets("fixture=employee", { subjectId: "admin" })).status,
		).toBe(400);
		const viaWorker = async (response: Promise<Response> | Response) => {
			const callsBefore = service.calls.length;
			await vi.waitFor(async () => {
				await worker();
				expect(service.calls.slice(callsBefore)).toEqual([
					"/.well-known/agent-infra-adapter",
					"/v1/resources/query",
				]);
			});
			return response;
		};
		const queryTargets = (cookie: string) => viaWorker(targets(cookie));
		const mine = await queryTargets("fixture=employee");
		expect(mine.status).toBe(200);
		expect(await mine.json()).toMatchObject({
			revision: 1,
			directory: {
				instanceId: "workstations",
				subjectId: "employee",
				devices: [
					{
						ref: "device-1",
						displayName: "Mac",
						status: "online",
						runtimes: [
							{
								ref: "runtime-1",
								displayName: "Codex",
								status: "available",
								capabilities: ["execute", "resume"],
							},
						],
					},
				],
			},
		});
		expect(await (await queryTargets("fixture=admin")).json()).toMatchObject({
			directory: { subjectId: "admin", devices: [] },
		});
		service.foreign(true);
		expect((await queryTargets("fixture=employee")).status).toBe(503);
		service.foreign(false);
		await sql`insert into platform.agents(id) values ('personal-test')`;
		await sql`insert into platform.agent_owners(agent_id,owner_id,created_at) values ('personal-test','employee',now())`;
		const path = "/api/v2/agents/personal-test/personal-runtime";
		const target = {
			serviceId: "workstations",
			deviceRef: "device-1",
			runtimeRef: "runtime-1",
		};
		const put = (
			expectedRevision: number,
			selected: typeof target | null,
			cookie = "fixture=employee",
		) =>
			app.request(path, {
				method: "PUT",
				headers: { cookie, "content-type": "application/json" },
				body: JSON.stringify({ expectedRevision, target: selected }),
			});
		expect(
			await (
				await app.request(path, { headers: { cookie: "fixture=employee" } })
			).json(),
		).toEqual({ revision: 0, target: null, services: ["workstations"] });
		expect(
			(await app.request(path, { headers: { cookie: "fixture=admin" } }))
				.status,
		).toBe(403);
		expect((await put(0, target, "fixture=admin")).status).toBe(403);
		expect(
			(await viaWorker(put(0, { ...target, runtimeRef: "unowned" }))).status,
		).toBe(403);
		await sql`insert into platform.agent_availability values('personal-test','organization','org')`;
		expect((await viaWorker(put(0, target))).status).toBe(409);
		await sql`delete from platform.agent_availability where agent_id='personal-test'`;
		const bound = await viaWorker(put(0, target));
		expect(bound.status).toBe(200);
		const expected = {
			revision: 1,
			target: { ...target, deviceName: "Mac", runtimeName: "Codex" },
			services: ["workstations"],
		};
		expect(await bound.json()).toEqual(expected);
		await expect(
			sql`insert into platform.agent_availability values('personal-test','user','other')`,
		).rejects.toMatchObject({
			constraint_name: "personal_runtime_owner_scope",
		});
		await expect(
			sql`insert into platform.agent_principal_grants(agent_id,principal_type,principal_id,grant_type,authorization_revision) values('personal-test','application','other','use','1')`,
		).rejects.toMatchObject({
			constraint_name: "personal_runtime_owner_scope",
		});
		await expect(
			sql`insert into platform.agent_owners values('personal-test','other',now())`,
		).rejects.toMatchObject({
			constraint_name: "personal_runtime_owner_scope",
		});
		service.online(false);
		const restarted = new ExternalServiceStore(db.databaseUrl);
		try {
			expect(
				await (
					await adminApp(restarted).request(path, {
						headers: { cookie: "fixture=employee" },
					})
				).json(),
			).toEqual(expected);
			expect(
				await (await queryTargets("fixture=employee")).json(),
			).toMatchObject({
				directory: {
					devices: [
						{
							ref: "device-1",
							status: "offline",
							runtimes: [{ ref: "runtime-1", status: "unavailable" }],
						},
					],
				},
			});
		} finally {
			await restarted.close();
		}
		expect((await put(0, null)).status).toBe(409);
		expect(await (await put(1, null)).json()).toEqual({
			revision: 2,
			target: null,
			services: ["workstations"],
		});
		await sql`insert into platform.agent_availability values('personal-test','user','other')`;
	} finally {
		await Promise.all([service.close(), store.close(), sql.end()]);
		await db.stop();
	}
}, 120000);
it("routes employee discovery to the verified provider across cutover and component restart", async () => {
	const db = await startPostgresTestDatabase("external-service-cutover");
	const sql = openPostgresTestClient(db);
	const manual = new PostgresPersonalRelayKeyStoreV1(db);
	const material = new PostgresRelayKeyVersionStoreV1(db);
	const a = await provider("a");
	const b = await provider("b");
	let store = new ExternalServiceStore(db.databaseUrl);
	let worker!: ReturnType<typeof createExternalServiceProbe>;
	function assemble() {
		worker = createExternalServiceProbe(
			store,
			decryptor,
			(input, init) => {
				const url = new URL(String(input));
				const target = [a, b].find((p) => p.origin === url.origin);
				if (!target) throw Error("unexpected destination");
				return fetch(new URL(url.pathname, target.local), init);
			},
			() => true,
		);
		return adminApp(store);
	}
	let app = assemble();
	let pending: Promise<void> | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	function start() {
		return setInterval(() => {
			if (!pending)
				pending = worker().finally(() => {
					pending = undefined;
				});
		}, 30);
	}
	const path = "/api/v2/admin/external-services";
	const call = (url: string, body?: object, admin = true) =>
		app.request(url, {
			method: body ? "POST" : "GET",
			headers: {
				"content-type": "application/json",
				cookie: admin ? "fixture=admin" : "fixture=user",
			},
			...(body ? { body: JSON.stringify(body) } : {}),
		});
	const command = (revision: number, action: string) =>
		call(`${path}/commands`, { id: "relay", revision, action });
	const save = (expectedRevision: number, target: typeof a) =>
		call(path, {
			id: "relay",
			url: target.origin,
			credential: target.credential,
			expectedRevision,
			modelEndpointId: "fixture-endpoint",
		});
	const discover = () =>
		call("/api/v2/me/external-service-authorizations", { id: "relay" }, false);
	try {
		await migratePlatformDatabase({ databaseUrl: db.databaseUrl });
		timer = start();
		expect((await call(path, undefined, false)).status).toBe(403);
		expect((await call(path, { id: "relay" }, false)).status).toBe(403);
		expect((await save(0, a)).status).toBe(200);
		expect((await command(1, "test")).status).toBe(200);
		expect((await command(1, "enable")).status).toBe(200);
		const versioned = (revision: number) =>
			store.relayAuthorizations(
				"relay",
				revision,
				{ actorId: "employee", traceId: "versioned-directory" },
				AbortSignal.timeout(5000),
			);
		expect(await versioned(1)).toEqual({
			revision: 1,
			directory: {
				schemaVersion: 2,
				instanceId: "relay",
				subjectId: "employee",
				items: [{ ref: "a", displayName: "a", version: "issuer-a-1" }],
			},
		});
		// A disabled employee with the same ID as a valid Agent is a different payer.
		await sql`insert into platform.agents(id) values ('shared-id')`;
		await sql`insert into platform.platform_user_disables(user_id) values ('shared-id')`;
		const agentDirectory = (agentId: string) =>
			store.agentRelayAuthorizations(
				"relay",
				1,
				agentId,
				AbortSignal.timeout(5000),
			);
		await expect(agentDirectory("shared-id")).resolves.toEqual({
			revision: 1,
			directory: {
				schemaVersion: 3,
				instanceId: "relay",
				subjectId: "shared-id",
				purpose: "agent-default",
				items: [{ ref: "a", displayName: "a", version: "issuer-a-1" }],
			},
		});
		const callsBefore = a.calls.length;
		await expect(agentDirectory("missing-agent")).rejects.toThrow();
		expect(a.calls).toHaveLength(callsBefore);
		a.foreign(true);
		await expect(agentDirectory("shared-id")).rejects.toThrow();
		a.foreign(false);
		a.setAgentPurpose("personal");
		await expect(agentDirectory("shared-id")).rejects.toThrow();
		a.setAgentPurpose("agent-default");
		expect(
			a.calls.filter((path) => path === "/v3/model-authorizations"),
		).toHaveLength(3);
		const agentServicePath =
			"/api/v2/agents/shared-id/relay-authorization-services";
		const agentSelectionPath =
			"/api/v2/agents/shared-id/relay-authorizations/relay";
		const selectForAgent = (
			ref: string | null,
			expectedRevision: number,
			cookie = "fixture=user",
		) =>
			app.request(agentSelectionPath, {
				method: "PUT",
				headers: { "content-type": "application/json", cookie },
				body: JSON.stringify({ ref, expectedRevision }),
			});
		await sql`insert into platform.agent_configuration_revisions(agent_id,revision,source_reference,created_at,configuration)
			values('shared-id',1,'fixture',now(),${sql.json({ schemaVersion: 3, agentId: "shared-id", revision: 1, source: { kind: "standard", templateId: "fixture" }, modelConfiguration: { options: [{ endpointId: "fixture-endpoint" }] } })})`;
		await sql`insert into platform.agent_owners(agent_id,owner_id,created_at) values('shared-id','employee',now())`;
		expect((await call(agentServicePath)).status).toBe(403);
		expect(
			await (await call(agentServicePath, undefined, false)).json(),
		).toEqual({
			services: [{ id: "relay", modelEndpointId: "fixture-endpoint" }],
		});
		expect(
			(
				await call(
					agentSelectionPath.replace(
						"/relay-authorizations/relay",
						"/relay-authorizations/other-provider",
					),
					undefined,
					false,
				)
			).status,
		).toBe(403);
		expect((await selectForAgent("a", 0, "fixture=admin")).status).toBe(403);
		expect((await selectForAgent("foreign-candidate", 0)).status).toBe(403);
		a.setExtraRefs(["agent-choice"]);
		expect(
			await (await call(agentSelectionPath, undefined, false)).json(),
		).toMatchObject({
			selection: "auto",
			effectiveRef: "a",
			items: [{ ref: "a" }, { ref: "agent-choice" }],
		});
		expect(
			await (await selectForAgent("agent-choice", 0)).json(),
		).toMatchObject({
			selection: "override",
			effectiveRef: "agent-choice",
			revision: 1,
		});
		expect((await selectForAgent(null, 0)).status).toBe(409);
		const admitAgent = () =>
			sql.begin((tx) =>
				relayForAdmission(
					tx,
					"agent-default",
					"shared-id",
					"fixture-endpoint",
					store,
					async () => null,
				),
			);
		const selected = await admitAgent();
		if (!selected) throw new Error("Owner-selected authorization unavailable");
		const [picked] =
			await sql`select authorization_ref,authorization_version from platform.relay_key_versions where key_id=${selected.keyId}`;
		expect(picked).toEqual({
			authorization_ref: "agent-choice",
			authorization_version: "v-agent-choice",
		});
		a.setExtraRefs([]);
		expect(await admitAgent()).toBeNull();
		expect(await (await selectForAgent(null, 1)).json()).toMatchObject({
			selection: "auto",
			effectiveRef: "a",
			revision: 2,
		});
		const firstAgent = await admitAgent();
		expect(firstAgent?.keyId).not.toEqual(selected.keyId);
		const selection = (update?: object) =>
			app.request("/api/v2/me/relay-authorizations/relay", {
				method: update ? "PUT" : "GET",
				headers: { "content-type": "application/json", cookie: "fixture=user" },
				...(update ? { body: JSON.stringify(update) } : {}),
			});
		expect(
			await (
				await call("/api/v2/me/relay-authorization-services", undefined, false)
			).json(),
		).toEqual({
			services: [{ id: "relay", modelEndpointId: "fixture-endpoint" }],
		});
		a.setExtraRefs(["second"]);
		expect(await (await selection()).json()).toMatchObject({
			selection: "auto",
			effectiveRef: "a",
			revision: 0,
		});
		expect(
			(await selection({ expectedRevision: 0, ref: "other-account" })).status,
		).toBe(403);
		expect(
			await (await selection({ expectedRevision: 0, ref: "second" })).json(),
		).toMatchObject({
			selection: "override",
			effectiveRef: "second",
			revision: 1,
		});
		a.setExtraRefs([]);
		expect(await (await selection()).json()).toMatchObject({
			selection: "unavailable",
			overrideRef: "second",
			effectiveRef: null,
		});
		expect((await selection({ expectedRevision: 0, ref: null })).status).toBe(
			409,
		);
		expect(
			await (await selection({ expectedRevision: 1, ref: null })).json(),
		).toMatchObject({
			selection: "auto",
			effectiveRef: "a",
			overrideRef: null,
			revision: 2,
		});
		await sql`insert into platform.agents(id) values('accept-agent')`;
		await sql`insert into platform.agent_configuration_revisions(agent_id,revision,source_reference,created_at,configuration) values('accept-agent',1,'synthetic',now(),${sql.json({ schemaVersion: 3, agentId: "accept-agent", revision: 1, modelConfiguration: { options: [{ optionId: "option", endpointId: "fixture-endpoint" }] } })})`;
		await sql`insert into platform.conversations(id,agent_id,actor_id,channel_id,status,session_generation,authorization_revision) values ('accept-conv','accept-agent','employee','web','active',1,'auth')`;
		let waitOrder = 0;
		const admit = (id: string) =>
			sql.begin(async (tx) => {
				const key = await relayForAdmission(
					tx,
					"personal",
					"employee",
					"fixture-endpoint",
					store,
					() =>
						currentRelayKeyVersionInTransaction(tx, {
							purpose: "personal",
							subjectId: "employee",
						}),
				);
				if (!key) throw new Error("No authorized candidate");
				await tx`insert into platform.conversation_executions(execution_id,conversation_id,agent_id,actor_id,channel_id,turn_id,status,session_generation,authorization_revision,created_at,execution_source,relay_key_purpose,relay_key_subject_id,relay_key_id,relay_key_version,model_configuration_revision,model_option_id,reasoning_level,task_wait_order,task_wait_deadline)
				values(${id},'accept-conv','accept-agent','employee','web',${id},'waiting',1,'auth',now(),'web','personal','employee',${key.keyId},${key.keyVersion},1,'option','low',${++waitOrder},now()+interval '1 hour')`;
				return key;
			});
		const first = await admit("auto");
		const setManual = (expected: number | null) =>
			manual.execute((tx) =>
				tx.replace("employee", expected, (binding) =>
					relayEncryptor.encrypt({
						...binding,
						plaintext: "synthetic-owner-relay-key",
					}),
				),
			);
		const manual1 = await setManual(null);
		expect(await (await selection()).json()).toMatchObject({
			selection: "manual",
			effectiveRef: null,
			revision: 3,
		});
		expect((await admit("manual")).keyVersion).toBe(manual1);
		a.empty(true);
		expect(await (await selection()).json()).toMatchObject({
			selection: "unavailable",
		});
		await expect(admit("manual-empty")).rejects.toThrow(
			"No authorized candidate",
		);
		a.empty(false);
		a.valid(false);
		await expect(admit("manual-revoked")).rejects.toThrow();
		a.valid(true);
		a.setExtraRefs(["second"]);
		expect(
			await (await selection({ expectedRevision: 3, ref: "second" })).json(),
		).toMatchObject({ selection: "override", revision: 4 });
		const second = await admit("second-candidate");
		const manual2 = await setManual(manual1);
		expect(await (await selection()).json()).toMatchObject({
			selection: "manual",
			effectiveRef: null,
			revision: 5,
		});
		expect((await admit("new-manual")).keyVersion).toBe(manual2);
		expect(
			await (await selection({ expectedRevision: 5, ref: null })).json(),
		).toMatchObject({ selection: "auto", effectiveRef: "a", revision: 6 });
		expect(await admit("auto-again")).toEqual(first);
		a.setExtraRefs([]);
		const issue = vi.fn(
			async (
				source: Parameters<
					NonNullable<Parameters<typeof material.readForExecution>[2]>
				>[0],
			) => {
				expect(source).toMatchObject({
					executionId: "second-candidate",
					serviceId: "relay",
					serviceRevision: 1,
					origin: a.origin,
					authorizationRef: "second",
					authorizationVersion: "v-second",
					binding: second,
				});
				return relayEncryptor.encrypt({
					...source.binding,
					plaintext: "synthetic-second-relay-key",
				});
			},
		);
		expect(await material.readForExecution(second, "auto", issue)).toBeNull();
		expect(issue).not.toHaveBeenCalled();
		expect(
			await material.readForExecution(second, "second-candidate", issue),
		).toMatchObject(second);
		expect(issue).toHaveBeenCalledOnce();

		expect((await discover()).status).toBe(200);
		expect((await save(1, b)).status).toBe(200);
		b.valid(false);
		expect((await command(2, "test")).status).toBe(503);
		expect((await command(2, "enable")).status).toBe(409);
		expect(await (await discover()).json()).toMatchObject({
			revision: 1,
			discovery: { subjectId: "employee", items: [{ ref: "a" }] },
		});
		b.valid(true);
		expect((await command(2, "test")).status).toBe(200);
		clearInterval(timer);
		await pending;
		// Roll back the first receipt after A has answered. The original row survives.
		await sql`create function reject_fixture_receipt() returns trigger language plpgsql as $$ begin raise exception 'fixture receipt rollback';end $$`;
		await sql`create trigger reject_fixture_receipt before update on platform.external_service_queries for each row execute function reject_fixture_receipt()`;
		const accepted = discover();
		await vi.waitFor(async () => {
			const [row] =
				await sql`select count(*)::int as n from platform.external_service_queries where receipt is null`;
			expect(row?.n).toBe(1);
		});
		await expect(worker()).rejects.toThrow();
		expect((await command(2, "enable")).status).toBe(200);
		await sql`drop trigger reject_fixture_receipt on platform.external_service_queries`;
		await worker();
		expect(await (await accepted).json()).toMatchObject({
			revision: 1,
			discovery: { items: [{ ref: "a" }] },
		});

		await store.close();
		store = new ExternalServiceStore(db.databaseUrl);
		app = assemble();
		timer = start();
		expect(await (await discover()).json()).toMatchObject({
			revision: 2,
			discovery: { subjectId: "employee", items: [{ ref: "b" }] },
		});
		expect(
			a.calls.filter((p) => p === "/v1/model-authorizations"),
		).toHaveLength(4);
		expect(
			b.calls.filter((p) => p === "/v1/model-authorizations"),
		).toHaveLength(1);
		expect(await versioned(2)).toMatchObject({
			revision: 2,
			directory: { items: [{ ref: "b", version: "issuer-b-1" }] },
		});
		b.foreign(true);
		await expect(versioned(2)).rejects.toThrow();
		expect((await discover()).status).toBe(503);
		expect(
			(
				await call(
					"/api/v2/me/external-service-authorizations",
					{ id: "relay", subjectId: "other-user" },
					false,
				)
			).status,
		).toBe(400);
		expect((await command(2, "disable")).status).toBe(200);
		expect((await discover()).status).toBe(409);
		const view = await (await call(path)).text();
		expect(view).toContain("external_service.access");
		expect(view).not.toContain(a.credential);
		expect(view).not.toContain(b.credential);
	} finally {
		clearInterval(timer);
		await pending;
		await Promise.all([
			a.close(),
			b.close(),
			store.close(),
			manual.close(),
			material.close(),
			sql.end(),
		]);
		await db.stop();
	}
}, 120000);

it.each([
	...['fixture-"quoted-credential', "fixture-\\escaped-credential"].flatMap(
		(credential) =>
			(["ref", "displayName"] as const).map((field) => ({ credential, field })),
	),
	{ credential: "model-authorization", field: "manifest" as const },
])(
	"rejects credential echo in $field before persisting a Worker receipt",
	async ({ credential, field }) => {
		const db = await startPostgresTestDatabase(
			"external-service-credential-echo",
		);
		const store = new ExternalServiceStore(db.databaseUrl);
		const sql = openPostgresTestClient(db);
		const endpoint = await provider("echo", {
			credential,
			...(field === "manifest" ? {} : { echo: field }),
		});
		try {
			await migratePlatformDatabase({ databaseUrl: db.databaseUrl });
			const actor = { actorId: "employee", traceId: "credential-echo" };
			await store.candidate(
				"relay",
				0,
				endpoint.origin,
				(revision) =>
					encryptor.encrypt({
						schemaVersion: 1,
						ownerType: "platform",
						ownerId: "relay",
						agentId: "relay",
						name: "adapter-credential",
						secretId: createHash("sha256")
							.update(endpoint.origin)
							.digest("hex"),
						secretVersion: revision,
						configRevision: revision,
						plaintext: credential,
						occurredAt: new Date().toISOString(),
					}),
				actor,
				"echo-endpoint",
			);
			await store.tested("relay", 1, true, actor);
			await store.change("relay", 1, "enable", actor);
			await sql`insert into platform.external_service_queries(operation_id,instance_id,revision,actor_id,action,expires_at)
			values ('echo','relay',1,'employee',${field === "manifest" ? "test" : "discover"},clock_timestamp()+interval '15 seconds')`;
			const worker = createExternalServiceProbe(
				store,
				decryptor,
				(input, init) => {
					const url = new URL(String(input));
					expect(url.origin).toBe(endpoint.origin);
					return fetch(new URL(url.pathname, endpoint.local), init);
				},
			);
			await worker();
			expect(endpoint.calls).toContain(
				field === "manifest"
					? "/.well-known/agent-infra-adapter"
					: "/v1/model-authorizations",
			);
			const [result] = await sql<
				{ receipt: unknown }[]
			>`select receipt from platform.external_service_queries where operation_id='echo'`;
			expect(result?.receipt).toEqual({ failed: true });
		} finally {
			await Promise.all([endpoint.close(), store.close(), sql.end()]);
			await db.stop();
		}
	},
	120000,
);

it("reads the complete bounded personal Runtime result while keeping control-plane HTTP responses small", async () => {
	const db = await startPostgresTestDatabase("personal-runtime-http-result");
	const store = new ExternalServiceStore(db.databaseUrl);
	const request = {
		schemaVersion: 1 as const,
		instanceId: "workstations",
		subjectId: "employee",
		deviceRef: "mac",
		runtimeRef: "runtime",
		conversationId: "conversation",
		executionId: "turn",
		sessionRef: "native-session",
	};
	const text = '中文运行结果 "确认"\\日志\n'.repeat(4096);
	const result = {
		...request,
		workspace: { status: "unverified" },
		status: "completed",
		text,
	};
	let body = JSON.stringify(result);
	const endpoint = await provider("runtime-result", {
		responseBody: () => body,
	});
	const transport: typeof fetch = (input, init) => {
		const url = new URL(String(input));
		expect(url.origin).toBe(endpoint.origin);
		return fetch(new URL(url.pathname, endpoint.local), init);
	};
	try {
		await migratePlatformDatabase({ databaseUrl: db.databaseUrl });
		const saved = await adminApp(store).request(
			"/api/v2/admin/external-services",
			{
				method: "POST",
				headers: {
					cookie: "fixture=admin",
					"content-type": "application/json",
				},
				body: JSON.stringify({
					id: request.instanceId,
					expectedRevision: 0,
					modelEndpointId: null,
					url: endpoint.origin,
					credential: endpoint.credential,
				}),
			},
		);
		expect(saved.status).toBe(200);
		const version = await store.version(request.instanceId, 1);
		if (!version) throw Error("Missing registered supplier");
		const read = (path: string) =>
			withExternalServiceClient(
				version,
				decryptor,
				transport,
				AbortSignal.timeout(5000),
				(call) =>
					call(path, path === "/v1/executions/result" ? request : undefined),
			);
		expect(Buffer.byteLength(body)).toBeGreaterThan(64 * 1024);
		await expect(read("/.well-known/agent-infra-adapter")).rejects.toThrow(
			"External service response exceeds limit",
		);
		expect(
			ExternalRuntimeResult.parse(await read("/v1/executions/result")),
		).toEqual(result);
		// JSON whitespace counts on the wire without changing the employee's answer.
		const resultWireLimit = 6 * 1024 * 1024 + 65_536;
		body += " ".repeat(resultWireLimit - Buffer.byteLength(body));
		expect(
			ExternalRuntimeResult.parse(await read("/v1/executions/result")),
		).toEqual(result);
		body += " ";
		await expect(read("/v1/executions/result")).rejects.toThrow(
			"External service response exceeds limit",
		);

		const answer = "回复😀\t\n\u0001".repeat(120_000);
		expect(Buffer.byteLength(answer)).toBeGreaterThan(1_048_576);
		const original = {
			...result,
			workspace: { status: "unverified" as const },
			status: "completed" as const,
			text: answer,
		};
		const readStream = (stream: ReadableStream<Uint8Array> | string) =>
			withExternalServiceClient(
				version,
				decryptor,
				async (_input, init) => {
					expect(new Headers(init?.headers).get("accept")).toContain(
						externalRuntimeResultStreamType,
					);
					return new Response(stream, {
						headers: { "content-type": externalRuntimeResultStreamType },
					});
				},
				AbortSignal.timeout(5000),
				(call) => call("/v1/executions/result", request),
			);
		await expect(readStream(streamCompletedResult(original))).resolves.toEqual(
			original,
		);
		await expect(
			readStream(streamCompletedResult({ ...original, executionId: "other" })),
		).rejects.toThrow("scope");
		const encoded = await new Response(streamCompletedResult(original)).text();
		await expect(
			readStream(
				encoded.slice(0, encoded.lastIndexOf("\n", encoded.length - 2) + 1),
			),
		).rejects.toThrow("Incomplete");
		await expect(readStream(encoded.replace("回复", "复回"))).rejects.toThrow(
			"Incomplete",
		);
		const splitCredential = "a".repeat(16380) + endpoint.credential;
		await expect(
			readStream(streamCompletedResult({ ...original, text: splitCredential })),
		).rejects.toThrow("Invalid external service response");
	} finally {
		await Promise.all([store.close(), endpoint.close()]);
		await db.stop();
	}
}, 120000);
