import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { connectionSystemAccessFingerprintV1 } from "@agent-infra/contracts/connection-consumer-profile";
import {
	paseoStdioCandidateBindingFile,
	paseoStdioCandidateIdentityV1,
	previewCandidateDecisionTokenFile,
} from "@agent-infra/model-catalog";
import { sessionSandboxReserveDigestV1 } from "@agent-infra/platform-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPlatformApp } from "./app.js";
import { assemblePlatformApi } from "./assembly.js";

const mountedFile = vi.hoisted(() => ({
	path: undefined as string | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
	const actual = await original<typeof import("node:fs/promises")>();
	return {
		...actual,
		readFile: (file: string, options: "utf8") => {
			if (file !== "/app/deployment/session-reserves.json")
				return actual.readFile(file, options);
			if (mountedFile.path) return actual.readFile(mountedFile.path, options);
			return Promise.reject(
				Object.assign(new Error("missing"), { code: "ENOENT" }),
			);
		},
	};
});
vi.mock("@agent-infra/platform-store", async (original) => ({
	...(await original<typeof import("@agent-infra/platform-store")>()),
	PostgresPlatformUserDisablesV1: class {
		async close() {}
		async isPlatformDisabled() {
			return false;
		}
	},
}));
vi.mock("./index.js", async () => ({
	createProductionPlatformApiAssemblyInputV1: (await import("./deployment.js"))
		.createProductionPlatformApiAssemblyInputV1,
	createPostgresOidcBrowserDeployment: () => ({
		browserAuth: { handleRequest: async () => null },
		identity: {
			resolve: async () => null,
			hydrateUsers: async () => new Map(),
		},
	}),
	createProductionSingleAgentTemplateReleaseAppV1: () => undefined,
}));

const sourceSha = "a".repeat(40);
const resources = {
	cpuMillis: 1000,
	memoryBytes: 2_147_483_648,
	storageBytes: 20_000_000_000,
};
function policy(enabled = true) {
	return {
		schemaVersion: 1,
		enabled,
		revision: 3,
		namespace: "api-reserve-test",
		totalBudget: resources,
		resourceCosts: enabled
			? [{ resourceConfigurationHash: "b".repeat(64), resources }]
			: [],
		maximumReserves: enabled ? 1 : 0,
		maximumConcurrentCreates: enabled ? 1 : 0,
		ttlMs: 60_000,
		cooldownMs: 1000,
		failureBackoffMs: 1000,
		profiles: enabled
			? [
					{
						agentId: "approved-agent",
						templateId: "codex",
						imageDigest: `sha256:${"c".repeat(64)}`,
						resourceConfigurationHash: "b".repeat(64),
						resources,
						storageConfigurationVersion: "storage-1",
						networkPolicyVersion: "network-1",
						signingConfigurationVersion: "signing-1",
						transportConfigurationVersion: "transport-1",
						connectionConfigurationVersion: "connection-1",
						minimum: 1,
						maximum: 1,
					},
				]
			: [],
	};
}

const publicKey = generateKeyPairSync("rsa", {
	modulusLength: 3072,
}).publicKey.export({ format: "der", type: "spki" });
const encryptionKeys = {
	schemaVersion: 1,
	activeWrappingKeyVersion: "key_01",
	keys: [
		{
			schemaVersion: 1,
			keyVersion: "key_01",
			wrappingAlgorithmVersion: "rsa-oaep-sha256:v1",
			publicKeySpkiDerBase64: publicKey.toString("base64"),
			publicKeyFingerprint: createHash("sha256")
				.update(publicKey)
				.digest("hex"),
			rsaModulusBits: 3072,
			status: "active",
		},
	],
};
let directory: string;
let configurationSequence = 0;
beforeEach(async () => {
	vi.resetModules();
	directory = await mkdtemp(join(tmpdir(), "api-reserve-entry-"));
	mountedFile.path = undefined;
	vi.stubEnv("PLATFORM_API_SESSION_RESERVES_FILE", undefined);
	vi.stubEnv("PLATFORM_API_NATIVE_METADATA_WORKER_ORIGIN", undefined);
	vi.stubEnv("PLATFORM_API_FILE_DEPLOYMENT_CONFIGURATION_FILE", undefined);
	vi.stubEnv(
		"PLATFORM_DATABASE_URL",
		"postgresql://fixture:fixture@127.0.0.1:1/platform",
	);
	const proxy = join(directory, "proxy-token");
	await writeFile(proxy, "s".repeat(43));
	vi.stubEnv("PLATFORM_API_PROXY_TOKEN_FILE", proxy);
	vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await rm(directory, { recursive: true, force: true });
});

async function load(
	modulePolicy?: unknown,
	registrationPolicy?: unknown,
	additionalExports = "",
) {
	const configuration = join(
		directory,
		`configuration-${++configurationSequence}.mjs`,
	);
	await writeFile(
		configuration,
		`
export const oidc = {issuer:"https://issuer.example.test",clientId:"platform",clientSecret:"fixture",allowEmailLink:true};
export const directorySnapshot = {endpoint:"https://directory.example.test",token:"x".repeat(32),organizationIdForDepartment:()=>"org"};
export const directorySearch = async () => [];
export const publicOrigin = "https://platform.example.test";
export const apiInput = {
  taskAdmissionPolicy: {maximumWaitingTasksPerAgent: 2, waitingTimeoutMs: 60000},
  loadAuthorityContext: async () => ({schemaVersion: 1, users: [], organizationIds: []}),
  imageRepository: "registry.example.test/agent",
  registry: {endpoint: "https://registry.example.test", imageReferencePrefix: "registry.example.test", admissionPolicyRef: "fixture", policy: {authorize: async () => ({status: "rejected"})}},
  templates: [], modelCatalog: {revision: "fixture", load: async () => ({})},
  channelPolicy: {revision: "fixture", bindings: []}, encryptionKeys: ${JSON.stringify(encryptionKeys)},
  resourceProfile: {profileId: "small", displayName: "Small", estimatedResources: {cpuMillicores: 1000, memoryMiB: 2048, storageGiB: 20}},
  ${modulePolicy === undefined ? "" : `sessionSandboxReserves: ${JSON.stringify(modulePolicy)},`}
  ${registrationPolicy === undefined ? "" : `connectionConsumerRegistration: ${JSON.stringify(registrationPolicy)},`}
};
${additionalExports}
`,
	);
	vi.stubEnv(
		"PLATFORM_API_CONFIGURATION_MODULE",
		pathToFileURL(configuration).href,
	);
	return import("./deployment-entry.js");
}

it.each(["unselected", "assembled", "incomplete"] as const)(
	"reads the %s stdio candidate from the API deployment assembly",
	async (state) => {
		if (state === "unselected") {
			expect(
				(await load()).readPlatformPaseoStdioCandidateV1(),
			).toBeUndefined();
			return;
		}
		const { previewCandidateAdoptionFixtureV1 } = await import(
			"../../platform-worker/src/preview-candidate-adoption.fixture.js"
		);
		const time = Date.now();
		const { stdio, bindingFile, receipt } =
			await previewCandidateAdoptionFixtureV1({
				stdioProvider: "codex",
				time,
				validUntil: time + 60_000,
			});
		if (!stdio) throw new Error("Expected the protected stdio fixture");
		const target = stdio.target;
		await writeFile(
			join(directory, paseoStdioCandidateBindingFile),
			bindingFile,
		);
		if (state === "assembled") {
			await writeFile(
				join(directory, previewCandidateDecisionTokenFile),
				"c".repeat(64),
			);
			const tokenFile = join(directory, "worker-token");
			await writeFile(tokenFile, "fixture-service-token");
			vi.stubEnv(
				"PLATFORM_API_NATIVE_METADATA_WORKER_ORIGIN",
				"http://platform-worker-native-metadata",
			);
			vi.stubEnv(
				"PLATFORM_API_NATIVE_METADATA_WORKER_SERVICE_TOKEN_FILE",
				tokenFile,
			);
			vi.stubEnv(
				"PLATFORM_API_NATIVE_METADATA_INSTANCE_UID",
				crypto.randomUUID(),
			);
		}
		const context = {
			sourceCommit: stdio.scope.source,
			namespace: stdio.scope.namespace,
			clusterUid: target.clusterUid,
			namespaceUid: target.namespaceUid,
			installationId: target.installationId,
		};
		const entry = await load(
			undefined,
			undefined,
			`
export const paseoStdioCandidateTarget = ${JSON.stringify(target)};
apiInput.templates.push(${JSON.stringify({
				templateId: target.templateId,
				validationContext: context,
				imageReference: `registry.example.test/agent@${target.imageDigest}`,
				imageDigest: target.imageDigest,
				allowedEnvironmentKeys: [],
				allowedSecretKeys: [],
				platformManagedKeys: [],
				connectionEnabled: false,
			})});
`,
		);
		if (state === "incomplete") {
			expect(() => entry.readPlatformPaseoStdioCandidateV1()).toThrow(
				"PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE",
			);
			return;
		}
		const readback = entry.readPlatformPaseoStdioCandidateV1();
		expect(readback).toEqual({
			binding: stdio,
			bindingSha256: receipt.bindingSha256,
		});
		if (!readback) throw new Error("Expected loaded candidate readback");
		const worker = vi.fn<typeof fetch>(async (_url, init) => {
			const body = JSON.parse(String(init?.body));
			return body.action === "acquire"
				? Response.json({
						decision: body.decision,
						token: crypto.randomUUID(),
						receipt,
					})
				: new Response(null, { status: 204 });
		});
		vi.stubGlobal("fetch", worker);
		try {
			const admission =
				entry.createPlatformApiAssemblyInput().candidateAdmission;
			if (!admission) throw new Error("Expected live admission");
			const actorId = stdio.scope.userIds[0];
			if (!actorId) throw new Error("Expected an approved principal");
			const request = {
				agentId: target.agentId,
				actorId,
				operation: "turn.submit",
			};
			await expect(
				admission({ ...request, session: {} }),
			).resolves.toBeUndefined();
			expect(worker).not.toHaveBeenCalled();
			const result = await admission(request);
			expect(result?.paseoStdioCandidate).toEqual(
				paseoStdioCandidateIdentityV1(readback.binding),
			);
			await result?.release();
			expect(worker).toHaveBeenCalledTimes(2);
		} finally {
			vi.unstubAllGlobals();
		}
	},
);

async function reserveFile(value: unknown, explicit = true) {
	const file = join(directory, "session-reserves.json");
	await writeFile(
		file,
		typeof value === "string" ? value : JSON.stringify(value),
		{ mode: 0o600 },
	);
	if (explicit) vi.stubEnv("PLATFORM_API_SESSION_RESERVES_FILE", file);
	else mountedFile.path = file;
	return file;
}

it.each(["default scope", "custom scope", "no Worker"])(
	"registers the protected handoff page through the ACK deployment with %s",
	async (mode) => {
		const configured = mode !== "no Worker";
		if (configured) {
			const tokenFile = join(directory, "worker-token");
			await writeFile(tokenFile, "fixture-service-token");
			vi.stubEnv(
				"PLATFORM_API_NATIVE_METADATA_WORKER_ORIGIN",
				"http://platform-worker-native-metadata",
			);
			vi.stubEnv(
				"PLATFORM_API_NATIVE_METADATA_WORKER_SERVICE_TOKEN_FILE",
				tokenFile,
			);
			vi.stubEnv(
				"PLATFORM_API_NATIVE_METADATA_INSTANCE_UID",
				crypto.randomUUID(),
			);
		}
		const entry = await load(
			undefined,
			undefined,
			mode === "custom scope"
				? `
export const nativeMetadataResolveRequest = async () => null;
export const nativeMetadataRequestRegistry = { register: () => "fixture", lookup: () => undefined, release() {}, clear() {} };
export const nativeMetadataCurrent = { serviceToken: "fixture-service-token", check: async () => ({ outcome: "denied" }) };
`
				: "",
		);
		const assembly = assemblePlatformApi(
			entry.createPlatformApiAssemblyInput(),
		);
		try {
			const app = createPlatformApp(assembly.dependencies);
			const response = await app.request(
				"/api/v1/conversations/conversation/executions/execution/browser/handoffs/handoff/page",
				{
					method: "POST",
					body: JSON.stringify({ kind: "view" }),
					headers: { "content-type": "application/json" },
				},
			);
			expect(response.status).toBe(configured ? 401 : 404);
			if (configured)
				expect(await response.json()).toMatchObject({
					code: "AUTHENTICATION_REQUIRED",
				});
		} finally {
			await assembly.close();
		}
	},
);

const registration = {
	schemaVersion: 1,
	sourceNamespace: "api-entry-test",
	revision: "policy-1",
	callbackUrl: "https://platform.example.test/connection/callback",
	resource: "https://connection.example.test/mcp",
	scope: "mcp:tools",
};

it("reads explicit dynamic Consumer registration policy from the production module", async () => {
	const entry = await load(undefined, registration);
	expect(
		entry.createPlatformApiAssemblyInput().connectionConsumerRegistration,
	).toEqual(registration);
});

const readerExport =
	'export const connectionRegistrationOwnerRead = { credentialHash: "a".repeat(64), directorySource: "directory" };';

it("mounts the protected Owner reader with all registration writers disabled", async () => {
	const entry = await load(
		undefined,
		{ mode: "owner_read_only", policy: registration },
		readerExport,
	);
	const input = entry.createPlatformApiAssemblyInput();
	expect(input.connectionConsumerRegistration).toBeUndefined();
	const assembly = assemblePlatformApi(input);
	try {
		const app = createPlatformApp(assembly.dependencies);
		expect(
			(
				await app.request(
					"/api/internal/connection-registration/v1/owners/api-entry-test/agent?purpose=create",
				)
			).status,
		).toBe(401);
	} finally {
		await assembly.close();
	}
});

it.each([
	[
		"missing machine reader",
		{ mode: "owner_read_only", policy: registration },
		"",
	],
	[
		"extra field",
		{ mode: "owner_read_only", policy: registration, write: true },
		readerExport,
	],
	["unknown mode", { mode: "read", policy: registration }, readerExport],
	["missing policy", { mode: "owner_read_only" }, readerExport],
	[
		"invalid policy",
		{
			mode: "owner_read_only",
			policy: { ...registration, sourceNamespace: "" },
		},
		readerExport,
	],
	[
		"invalid machine reader",
		{ mode: "owner_read_only", policy: registration },
		'export const connectionRegistrationOwnerRead = { credentialHash: "invalid", directorySource: "directory" };',
	],
	[
		"array credential hash",
		{ mode: "owner_read_only", policy: registration },
		'export const connectionRegistrationOwnerRead = { credentialHash: ["a".repeat(64)], directorySource: "directory" };',
	],
	[
		"array directory source",
		{ mode: "owner_read_only", policy: registration },
		'export const connectionRegistrationOwnerRead = { credentialHash: "a".repeat(64), directorySource: ["directory"] };',
	],
] as const)(
	"refuses read-only configuration with %s",
	async (_reason, value, exported) => {
		await expect(load(undefined, value, exported)).rejects.toThrow(
			/CONNECTION_(?:REGISTRATION_OWNER_CONFIGURATION|CONSUMER_REGISTRATION)_INVALID/,
		);
	},
);

const historicalConfiguration = `{
	schemaVersion: 1, sourceContract: "connection-historical-revocation-v1", algorithm: "Ed25519",
	publisherId: "publisher-fixture", sourceEnvironment: "connection-fixture", audience: "platform-fixture",
	approvalRevision: "approval-1", directory: "/mnt/example",
	keys: [{ kid: "fixture-key", jwk: { kty: "OKP", crv: "Ed25519", x: "A".repeat(43) } }],
}`;

it("binds the approved configuration exported by the mounted deployment module", async () => {
	const entry = await load(
		undefined,
		undefined,
		`export const connectionHistoricalRevocation = ${historicalConfiguration};
apiInput.connectionHistoricalRevocation = { ...connectionHistoricalRevocation, publisherId: "nested" };`,
	);
	expect(
		entry.createPlatformApiAssemblyInput().connectionHistoricalRevocation,
	).toMatchObject({
		scope: {
			publisherId: "publisher-fixture",
			sourceEnvironment: "connection-fixture",
			audience: "platform-fixture",
		},
		read: expect.any(Function),
	});
});

it.each([
	["missing", ""],
	[
		"provided only in apiInput",
		`apiInput.connectionHistoricalRevocation = ${historicalConfiguration};`,
	],
	[
		"a static record",
		'export const connectionHistoricalRevocation = { registrationStatus: "revoked" };',
	],
	[
		"an injected reader",
		"export const connectionHistoricalRevocation = async () => null;",
	],
])(
	"keeps historical revocation disabled when its deployment configuration is %s",
	async (_case, configuration) => {
		const entry = await load(undefined, undefined, configuration);
		expect(
			entry.createPlatformApiAssemblyInput().connectionHistoricalRevocation,
		).toBeUndefined();
	},
);

it("keeps registration disabled when its production module policy is absent", async () => {
	const entry = await load();
	expect(
		entry.createPlatformApiAssemblyInput().connectionConsumerRegistration,
	).toBeUndefined();
});

it("rejects an incomplete production registration source before creating an API assembly", async () => {
	await expect(
		load(undefined, { schemaVersion: 1, sourceNamespace: "" }),
	).rejects.toThrow("CONNECTION_CONSUMER_REGISTRATION_INVALID");
});

it.each([true, false])(
	"loads mounted reserve enabled=%s through the real API assembly",
	async (enabled) => {
		const configuration = policy(enabled);
		const input = { ...configuration, sourceSha };
		await reserveFile(input, false);
		const entry = await load();
		expect(
			entry.createPlatformApiAssemblyInput().sessionSandboxReserves,
		).toEqual(configuration);
		expect(entry.readPlatformSessionReserveDeploymentV1()).toEqual({
			source: "file",
			sourceSha,
			configurationHash: sessionSandboxReserveDigestV1(input),
			configuration,
		});
		expect(
			JSON.stringify(entry.readPlatformSessionReserveDeploymentV1()),
		).not.toContain("s".repeat(43));
	},
);

it.each(["unconfigured", "manual", "full"] as const)(
	"keeps manual OAuth dormant in the API production assembly with %s configuration",
	async (mode) => {
		const systemAccess = {
			schemaVersion: 1 as const,
			publicOrigin: "https://connection.example.test",
			mcpPath: "/mcp",
			audience: "https://connection.example.test/mcp",
			egressProfile: { ref: "fixture-egress", revision: "r1" },
			issuer: "https://connection.example.test/",
			oauthCallbackUrl:
				"https://platform.example.test/api/connection-installations/callback",
		};
		const approval = {
			schemaVersion: 1,
			configFingerprint: connectionSystemAccessFingerprintV1(systemAccess),
			egressEnforced: true,
			source: { ref: "fixture-approval", revision: "r1" },
		};
		const manual =
			mode === "unconfigured"
				? ""
				: 'export const connectionManualInstallationClientName = "synthetic-install-name";';
		const system =
			mode === "full"
				? `export const connectionSystemAccess = ${JSON.stringify(systemAccess)}; export const connectionSystemAccessApproval = ${JSON.stringify(approval)};
apiInput.connectionInstallation = { publicOrigin, manualInstallation: { systemAccess: connectionSystemAccess, approval: connectionSystemAccessApproval, clientName: "synthetic-install-name" } };`
				: "";
		const authFile = join(directory, "unused-callback-file");
		vi.stubEnv("PLATFORM_API_CONNECTION_CALLBACK_AUTH_FILE", authFile);
		const blocked = await load(
			undefined,
			undefined,
			`${manual}
${system}`,
		);
		expect(
			blocked.createPlatformApiAssemblyInput().connectionInstallation,
		).toBeUndefined();
		expect(
			blocked.createPlatformApiAssemblyInput().connectionInstallationCallback,
		).toBeUndefined();

		vi.resetModules();
		const standard = {
			schemaVersion: 1,
			ref: "standard",
			revision: "r1",
			clientId: "standard-client",
			issuer: systemAccess.issuer,
			authorizationEndpoint: `${systemAccess.issuer}oauth/authorize`,
			tokenEndpoint: `${systemAccess.issuer}oauth/token`,
			revocationEndpoint: `${systemAccess.issuer}oauth/revoke`,
			resource: systemAccess.audience,
			scope: "mcp",
			callbackUrl: systemAccess.oauthCallbackUrl,
			runtimeOrigin: "https://runtime.example.test:3443/",
			configFingerprint: approval.configFingerprint,
			source: approval.source,
		};
		const active = await load(
			undefined,
			undefined,
			`${manual}
export const connectionInstallationConfiguration = ${JSON.stringify(standard)};`,
		);
		const input = active.createPlatformApiAssemblyInput();
		expect(input.connectionInstallation?.configuration).toEqual(standard);
		expect(input.connectionInstallation?.manualInstallation).toBeUndefined();
		expect(typeof input.connectionInstallationCallback?.forward).toBe(
			"function",
		);
		const warnings = vi
			.mocked(console.warn)
			.mock.calls.flat()
			.filter(
				(value) =>
					typeof value === "string" &&
					value.includes("CONNECTION_MANUAL_INSTALLATION_DORMANT"),
			);
		expect(warnings).toHaveLength(mode === "unconfigured" ? 0 : 2);
		// #4199 C2: without an exception approval record the route stays dormant.
		for (const warning of warnings)
			expect(JSON.parse(String(warning))).toEqual({
				service: "platform-api",
				code: "CONNECTION_MANUAL_INSTALLATION_DORMANT",
				reason: "exception_approval_missing",
			});
	},
);

it("accepts an explicit file and equal module config with different key order", async () => {
	const configuration = policy();
	await reserveFile({ ...configuration, sourceSha });
	const entry = await load(
		Object.fromEntries(Object.entries(configuration).reverse()),
	);
	expect(entry.createPlatformApiAssemblyInput().sessionSandboxReserves).toEqual(
		configuration,
	);
	const first = entry.readPlatformSessionReserveDeploymentV1();
	if (!first.configuration) throw new Error("Expected reserve configuration");
	Object.assign(first.configuration, { revision: 999 });
	expect(
		entry.readPlatformSessionReserveDeploymentV1().configuration?.revision,
	).toBe(3);
	expect(
		entry.createPlatformApiAssemblyInput().sessionSandboxReserves?.revision,
	).toBe(3);
});

it.each([undefined, false, true])(
	"keeps module-only reserve behavior (%s)",
	async (enabled) => {
		const configuration = enabled === undefined ? undefined : policy(enabled);
		const entry = await load(configuration);
		expect(
			entry.createPlatformApiAssemblyInput().sessionSandboxReserves,
		).toEqual(configuration);
		expect(entry.readPlatformSessionReserveDeploymentV1()).toEqual({
			source: "module",
			sourceSha: null,
			configurationHash: null,
			configuration: configuration ?? null,
		});
	},
);

it("rejects a conflicting module config even with a valid mounted file", async () => {
	await reserveFile({ ...policy(), sourceSha });
	await expect(load({ ...policy(), revision: 2 })).rejects.toThrow(
		"SESSION_RESERVE_DEPLOYMENT_CONFIGURATION_CONFLICT",
	);
});

it("fails closed when an explicitly selected file is absent", async () => {
	vi.stubEnv(
		"PLATFORM_API_SESSION_RESERVES_FILE",
		join(directory, "missing.json"),
	);
	await expect(load(policy())).rejects.toThrow(
		"SESSION_RESERVE_DEPLOYMENT_CONFIGURATION_MISSING",
	);
});

it("does not fall back to the module when the selected file cannot be read", async () => {
	vi.stubEnv("PLATFORM_API_SESSION_RESERVES_FILE", directory);
	await expect(load(policy())).rejects.toThrow(
		"SESSION_RESERVE_DEPLOYMENT_CONFIGURATION_INVALID",
	);
});

it("validates module policy even when a valid file is mounted", async () => {
	await reserveFile({ ...policy(), sourceSha });
	await expect(load({ ...policy(), token: "private-value" })).rejects.toThrow(
		/^SESSION_RESERVE_DEPLOYMENT_CONFIGURATION_INVALID$/,
	);
});

it("strips source metadata from an equal module policy before Core use", async () => {
	const input = { ...policy(), sourceSha };
	await reserveFile(input);
	const entry = await load(input);
	expect(entry.createPlatformApiAssemblyInput().sessionSandboxReserves).toEqual(
		policy(),
	);
});

it.each([
	["empty-path", ""],
	["relative-path", "relative.json"],
])("rejects explicit %s", async (_name, file) => {
	vi.stubEnv("PLATFORM_API_SESSION_RESERVES_FILE", file);
	await expect(load()).rejects.toThrow(
		"SESSION_RESERVE_DEPLOYMENT_CONFIGURATION_INVALID",
	);
});

it.each([
	["malformed-json", "{private-value"],
	["null", null],
	["array", []],
	["bad-policy", { ...policy(), maximumReserves: -1 }],
	["non-string-namespace", { ...policy(), namespace: 123 }],
	[
		"non-string-agent",
		{
			...policy(),
			profiles: [
				{ ...policy().profiles[0], agentId: { credential: "private-value" } },
			],
		},
	],
	["source-metadata", { ...policy(), sourceSha: "credential-sentinel" }],
	["unknown-field", { ...policy(), credential: "private-value" }],
	[
		"unknown-profile-field",
		{
			...policy(),
			profiles: [{ ...policy().profiles[0], profileDigest: "private-value" }],
		},
	],
	[
		"unknown-cost-field",
		{
			...policy(),
			resourceCosts: [{ ...policy().resourceCosts[0], token: "private-value" }],
		},
	],
])(
	"rejects %s before API assembly without exposing input",
	async (_name, input) => {
		await reserveFile(input);
		await expect(load()).rejects.toThrow(
			/^SESSION_RESERVE_DEPLOYMENT_CONFIGURATION_INVALID$/,
		);
	},
);
