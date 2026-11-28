import {
	DeploymentConfigurationProjectionV2Schema,
	DeploymentConfigurationProjectionV3Schema,
} from "@agent-infra/contracts/pilot";
import { EmployeeIdentityUnavailableError } from "@agent-infra/identity";
import type { OperationalEvent } from "@agent-infra/observability";
import { createHttpObservability } from "@agent-infra/observability/http";
import type { ReadDeploymentBrowsers } from "@agent-infra/platform-core";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createDeploymentConfigurationProjectionV2 } from "../deployment-admissions.js";
import { HttpProtocolError } from "./common.js";
import { registerDeploymentConfigurationRoutes } from "./deployment-configuration-routes.js";

const identity = {
	schemaVersion: 1 as const,
	userId: "user-1",
	displayName: "User",
	accountStatus: "active" as const,
	organizationIds: ["org-1"],
	roles: ["employee" as const],
	authorizationRevision: "authorization-1",
};

const digest = `sha256:${"a".repeat(64)}`;
const template = {
	templateId: "template-standard",
	displayName: "Standard Agent",
	imageDigest: digest,
	imageReference: `registry.example.test/agents/standard@${digest}`,
	allowedEnvironmentKeys: ["LOG_LEVEL"],
	allowedSecretKeys: ["MODEL_API_KEY"],
	platformManagedKeys: [],
	connectionEnabled: false,
};

const snapshot = (validUntil: number, endpoints = true) => ({
	schemaVersion: 1,
	revision: "catalog-a",
	validUntil,
	endpoints: endpoints
		? [
				{
					endpointId: "endpoint-prod",
					baseUrl: "https://secret.example.test/v1",
					origin: "https://secret.example.test",
					protocol: "openai-responses-v1",
					security: { tls: "verify-peer", redirects: "reject" },
					capabilities: {
						streaming: true,
						tools: true,
						reasoningLevels: ["balanced", "deep"],
					},
					allowedModels: ["model-a"],
					available: true,
				},
			]
		: [],
});

function createApp(
	read: () => Promise<unknown>,
	readBrowsers?: ReadDeploymentBrowsers,
) {
	const app = new Hono();
	app.onError((error, context) =>
		error instanceof HttpProtocolError
			? context.json(error.body, error.status)
			: context.json({ error: "internal" }, 500),
	);
	registerDeploymentConfigurationRoutes(app, {
		identity: {
			resolve: vi.fn().mockResolvedValue(identity),
			hydrateUsers: vi.fn(),
		},
		read,
		readBrowsers,
	});
	return app;
}

describe("deployment configuration projection", () => {
	it("returns browser release status in V3 and keeps the V2 response strict", async () => {
		const read = createDeploymentConfigurationProjectionV2({
			templates: [],
			modelCatalog: { revision: "catalog-1", load: async () => ({}) },
		});
		const app = createApp(read);
		const response = await app.request("/api/v3/deployment/configuration");
		expect(response.status).toBe(200);
		expect(response.headers.has("expires")).toBe(false);
		const body = DeploymentConfigurationProjectionV3Schema.parse(
			await response.json(),
		);
		expect(body.schemaVersion).toBe(3);
		expect(body.templates).toHaveLength(4);
		for (const row of body.templates) {
			expect(row.browser).toEqual({
				status: "not_configured",
				reason: "unregistered",
			});
		}
		const legacy = await app.request("/api/v2/deployment/configuration");
		expect(legacy.headers.has("expires")).toBe(false);
		expect(
			DeploymentConfigurationProjectionV2Schema.safeParse(await legacy.json())
				.success,
		).toBe(true);
	});
	it("exposes only the available operations and reads release evidence only for V3", async () => {
		const read = createDeploymentConfigurationProjectionV2({
			templates: [template],
			modelCatalog: { revision: "catalog", load: async () => ({}) },
		});
		const browsers: ReadDeploymentBrowsers = vi.fn(
			async () =>
				new Map([
					[
						template.templateId,
						{
							status: "available" as const,
							operations: ["navigate" as const],
							validUntil: Date.now() + 60_000,
						},
					],
				]),
		);
		const app = createApp(read, browsers);
		const legacy = await app.request("/api/v2/deployment/configuration");
		expect(
			DeploymentConfigurationProjectionV2Schema.parse(await legacy.json())
				.templates[0],
		).not.toHaveProperty("browser");
		expect(browsers).not.toHaveBeenCalled();
		const response = await app.request("/api/v3/deployment/configuration");
		const current = DeploymentConfigurationProjectionV3Schema.parse(
			await response.json(),
		);
		expect(current.templates[0]?.browser).toEqual({
			status: "available",
			operations: ["navigate"],
		});
		expect(response.headers.get("cache-control")).toBe("no-store");
		const date = Date.parse(response.headers.get("date") ?? "");
		const expires = Date.parse(response.headers.get("expires") ?? "");
		expect(expires - date).toBeGreaterThanOrEqual(59_000);
		expect(expires - date).toBeLessThanOrEqual(60_000);
		expect(browsers).toHaveBeenCalledOnce();
	});
	it("withdraws browser evidence that expired while reading the directory", async () => {
		const read = createDeploymentConfigurationProjectionV2({
			templates: [template],
			modelCatalog: { revision: "catalog", load: async () => ({}) },
		});
		const app = createApp(
			read,
			async () =>
				new Map([
					[
						template.templateId,
						{
							status: "available",
							operations: ["navigate"],
							validUntil: Date.now(),
						},
					],
				]),
		);
		const response = await app.request("/api/v3/deployment/configuration");
		const current = DeploymentConfigurationProjectionV3Schema.parse(
			await response.json(),
		);
		expect(current.templates[0]?.browser).toEqual({
			status: "stale",
			reason: "expired",
		});
		expect(response.headers.has("expires")).toBe(false);
	});
	it.each(["current_status", "service_bind", "identity_id"] as const)(
		"keeps identity %s failure closed before the configuration reader",
		async (stage) => {
			const events: OperationalEvent[] = [];
			const read = vi.fn();
			const failure = {
				stage,
				reason: "dependency_rejected" as const,
				deadlineExpired: false,
				causeCode: "ECONNRESET",
				elapsedMs: 25,
			};
			const error = Object.assign(
				new EmployeeIdentityUnavailableError(failure),
				{
					privateDetail: "PRIVATE_COOKIE_UID_DN_CANARY",
				},
			);
			const app = new Hono();
			app.use(
				"*",
				createHttpObservability({ record: (event) => events.push(event) }),
			);
			app.onError((error, context) =>
				error instanceof HttpProtocolError
					? context.json(error.body, error.status)
					: context.json({}, 500),
			);
			registerDeploymentConfigurationRoutes(app, {
				identity: {
					resolve: vi.fn().mockRejectedValue(error),
					hydrateUsers: vi.fn(),
				},
				read,
			});
			for (const version of [2, 3]) {
				const response = await app.request(
					`/api/v${version}/deployment/configuration`,
				);
				expect(response.status).toBe(503);
				expect(await response.json()).toMatchObject({
					code: "DEPENDENCY_UNAVAILABLE",
				});
			}
			expect(read).not.toHaveBeenCalled();
			expect(events[0]).toMatchObject({
				failureStep: "identity.resolve",
				errorClass: "EmployeeIdentityUnavailableError",
				identityFailure: failure,
			});
			expect(JSON.stringify(events)).not.toContain(
				"PRIVATE_COOKIE_UID_DN_CANARY",
			);
		},
	);

	it("projects choices without endpoint or image sensitive material", async () => {
		const read = createDeploymentConfigurationProjectionV2({
			templates: [{ ...template, templateId: "codex", displayName: "Codex" }],
			modelCatalog: {
				revision: "catalog-a",
				load: async () => snapshot(Date.now() + 60_000),
			},
		});
		const response = await createApp(read).request(
			"/api/v2/deployment/configuration",
		);

		expect(response.status).toBe(200);
		const body = await response.json();
		expect(DeploymentConfigurationProjectionV2Schema.parse(body)).toEqual({
			schemaVersion: 2,
			status: "populated",
			templates: [
				{
					templateId: "codex",
					displayName: "Codex",
					connectionEnabled: false,
					allowedEnvironmentKeys: ["LOG_LEVEL"],
					allowedSecretKeys: ["MODEL_API_KEY"],
					readiness: { state: "unverified", revision: null },
				},
				...[
					["claude", "Claude Code"],
					["opencode", "OpenCode"],
					["pi", "Pi"],
				].map(([templateId, displayName]) => ({
					templateId,
					displayName,
					connectionEnabled: false,
					allowedEnvironmentKeys: [],
					allowedSecretKeys: [],
					readiness: { state: "unregistered", revision: null },
				})),
			],
			modelCatalog: {
				status: "populated",
				revision: "catalog-a",
				endpoints: [
					{
						endpointId: "endpoint-prod",
						displayName: "endpoint-prod",
						models: [
							{
								modelId: "model-a",
								// ADR-0029：端点登记 balanced/deep，标准模板仍只提供平台固定档位。
								reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
							},
						],
					},
				],
			},
			multiServiceResourceCap: {
				cpuMillicores: 2_000,
				memoryMiB: 4_096,
				storageGiB: 20,
			},
			multiServiceResourceDefaultProfileRef: "default",
			multiServiceResourceProfiles: [
				{
					displayName: "Default multi-service",
					estimatedResources: {
						cpuMillicores: 100,
						memoryMiB: 128,
						storageGiB: 1,
					},
					profileId: "default",
				},
			],
			multiServiceResourceProfilesSource: "default",
		});
		const text = JSON.stringify(body);
		expect(text).not.toContain("secret.example.test");
		expect(text).not.toContain(digest);
	});

	it("projects deployment-owned profiles and cap without Kubernetes quantities", async () => {
		const read = createDeploymentConfigurationProjectionV2({
			templates: [],
			modelCatalog: {
				revision: "catalog-a",
				load: async () => snapshot(Date.now() + 60_000),
			},
			multiServiceResourceProfiles: [
				{
					profileId: "database",
					displayName: "Database",
					estimatedResources: {
						cpuMillicores: 500,
						memoryMiB: 1_024,
						storageGiB: 10,
					},
					resources: {
						requests: { cpu: "250m", memory: "512Mi" },
						limits: { cpu: "500m", memory: "1Gi" },
					},
					storageSize: "10Gi",
				},
			],
			multiServiceResourceCap: {
				cpuMillicores: 1_000,
				memoryMiB: 2_048,
				storageGiB: 12,
			},
		});
		const response = await createApp(read).request(
			"/api/v2/deployment/configuration",
		);
		const body = DeploymentConfigurationProjectionV2Schema.parse(
			await response.json(),
		);
		expect(body).toMatchObject({
			multiServiceResourceDefaultProfileRef: "default",
			multiServiceResourceProfilesSource: "deployment",
			multiServiceResourceCap: {
				cpuMillicores: 1_000,
				memoryMiB: 2_048,
				storageGiB: 12,
			},
			multiServiceResourceProfiles: [
				{ profileId: "default" },
				{
					profileId: "database",
					displayName: "Database",
					estimatedResources: {
						cpuMillicores: 500,
						memoryMiB: 1_024,
						storageGiB: 10,
					},
					storageSize: "10Gi",
				},
			],
		});
		expect(JSON.stringify(body)).not.toContain("512Mi");
	});

	it("marks a catalog empty when available endpoints have no selectable models", async () => {
		const empty = snapshot(Date.now() + 60_000);
		const endpoint = empty.endpoints[0];
		if (!endpoint) throw new Error("fixture endpoint missing");
		const read = createDeploymentConfigurationProjectionV2({
			templates: [template],
			modelCatalog: {
				revision: "catalog-a",
				load: async () => ({
					...empty,
					endpoints: [{ ...endpoint, allowedModels: null }],
				}),
			},
		});

		const response = await createApp(read).request(
			"/api/v2/deployment/configuration",
		);
		const body = DeploymentConfigurationProjectionV2Schema.parse(
			await response.json(),
		);

		expect(body.status).toBe("populated");
		expect(body.modelCatalog.status).toBe("empty");
	});

	it.each([
		["empty", snapshot(Date.now() + 60_000, false)],
		["stale", snapshot(Date.now() - 1)],
		["unavailable", new Error("catalog unavailable")],
	] as const)("returns a stable %s catalog state", async (status, value) => {
		const read = createDeploymentConfigurationProjectionV2({
			templates: [],
			modelCatalog: {
				revision: "catalog-a",
				load: async () => {
					if (value instanceof Error) throw value;
					return value;
				},
			},
		});
		const response = await createApp(read).request(
			"/api/v2/deployment/configuration",
		);

		expect(response.status).toBe(200);
		const body = DeploymentConfigurationProjectionV2Schema.parse(
			await response.json(),
		);
		expect(body.status).toBe(status);
		expect(body.modelCatalog.status).toBe(status);
		expect(body.templates).toHaveLength(4);
		expect(
			body.templates.every(
				(template) => template.readiness?.state === "unregistered",
			),
		).toBe(true);
		expect(body.modelCatalog.endpoints).toEqual([]);
	});

	it("marks a loader revision mismatch stale before presenting choices", async () => {
		const read = createDeploymentConfigurationProjectionV2({
			templates: [],
			modelCatalog: {
				revision: "catalog-current",
				load: async () => snapshot(Date.now() + 60_000),
			},
		});
		const response = await createApp(read).request(
			"/api/v2/deployment/configuration",
		);

		expect(response.status).toBe(200);
		const body = DeploymentConfigurationProjectionV2Schema.parse(
			await response.json(),
		);
		expect(body.status).toBe("stale");
		expect(body.modelCatalog.status).toBe("stale");
		expect(body.modelCatalog.endpoints).toEqual([]);
	});
});
