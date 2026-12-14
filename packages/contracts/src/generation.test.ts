import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

import {
	StandardTemplateReleaseApplyAllResponseV2Schema,
	StandardTemplateReleaseApplyResponseV1Schema,
} from "./pilot/template-release.ts";
import {
	parsePreviewCandidateDecisionRequestV1,
	previewCandidateDecisionPath,
} from "./runtime/preview-candidate-decision.ts";

const generatorPath = fileURLToPath(new URL("./generate.mjs", import.meta.url));
const schemaNames = [
	"IdempotencyKeyV1",
	"OpaqueCursorV1",
	"OpaqueIdV1",
	"ProtocolErrorV1",
	"RequestIdV1",
	"RetryableV1",
	"Rfc3339TimestampV1",
	"SchemaVersionV1",
	"TraceIdV1",
];

function generate() {
	return execFileSync(process.execPath, [generatorPath, "--stdout"], {
		encoding: "utf8",
		maxBuffer: 16 * 1024 * 1024,
	});
}

describe("standard contract artifacts", () => {
	it("publishes the same candidate decision messages that the internal handler accepts", () => {
		const api = JSON.parse(generate()).previewCandidateDecisionOpenapi;
		expect(api.openapi).toBe("3.1.0");
		expect(api.security).toEqual([{ PreviewCandidateApiBearer: [] }]);
		const post = api.paths[previewCandidateDecisionPath].post;
		const matches = new Ajv2020({ strictTuples: false }).compile(
			post.requestBody.content["application/json"].schema,
		);
		const id = "12345678-abcd-1234-abcd-123456abcdef";
		const acquire = {
			action: "acquire",
			instance: id,
			process: id,
			decision: id,
			issuedAt: 1000,
			operation: "execution.renew",
		};
		for (const [body, valid] of [
			[acquire, true],
			[{ ...acquire, action: "release", token: id }, true],
			[{ ...acquire, action: "release" }, false],
			[{ ...acquire, token: id }, false],
			[{ ...acquire, issuedAt: 0 }, false],
		] as const) {
			expect(parsePreviewCandidateDecisionRequestV1(body).success).toBe(valid);
			expect(matches(body)).toBe(valid);
		}
	}, 30_000);
	it("publishes the exact Task C path/schema set with Bearer authentication", () => {
		const document = JSON.parse(generate()).pilotBrowserOpenapi;
		expect(
			Object.keys(document.paths).filter((path) => path.includes("/tasks")),
		).toEqual([
			"/api/v1/agents/{agentId}/tasks",
			"/api/v1/conversations/{conversationId}/tasks/{executionId}",
			"/api/v1/conversations/{conversationId}/tasks/{executionId}/cancel",
			"/api/v1/conversations/{conversationId}/tasks/{executionId}/events",
		]);
		expect(
			Object.keys(document.components.schemas).filter((name) =>
				name.includes("Task"),
			),
		).toEqual([
			"CancelTaskRequestV1",
			"SubmitTaskRequestV1",
			"TaskAcceptedV1",
			"TaskCancellationV1",
			"TaskProjectionV1",
			"TaskSseMessageV1",
			"TaskStatusEventV1",
		]);
		expect(document.components.securitySchemes.platformApiCredential).toEqual({
			type: "http",
			scheme: "bearer",
		});
		for (const path of [
			"/api/v1/agents/{agentId}/tasks",
			"/api/v1/conversations/{conversationId}/tasks/{executionId}",
			"/api/v1/conversations/{conversationId}/tasks/{executionId}/cancel",
			"/api/v1/conversations/{conversationId}/tasks/{executionId}/events",
		]) {
			const operation = document.paths[path].post ?? document.paths[path].get;
			expect(operation.security).toEqual([{ platformApiCredential: [] }]);
		}
	}, 30_000);

	it("keeps publication response validation equivalent in generated OpenAPI and Zod", () => {
		const artifacts = JSON.parse(generate());
		const schema =
			artifacts.standardTemplateReleaseOpenapi.paths[
				"/internal/ops/standard-template-releases/{releaseId}/apply"
			].post.responses["202"].content["application/json"].schema;
		const validate = new Ajv2020({ strictTuples: false }).compile(schema);
		for (const { changedFields, accepted } of [
			{ changedFields: ["source"], accepted: true },
			{ changedFields: [], accepted: false },
			{ changedFields: ["source", "modelConfiguration"], accepted: false },
			{ changedFields: ["source", {}], accepted: false },
			{ changedFields: ["source", "source"], accepted: false },
			{ changedFields: ["modelConfiguration"], accepted: false },
		]) {
			const response = {
				schemaVersion: 1,
				agentId: "agent_01",
				configurationRevision: 8,
				changedFields,
			};
			expect(
				StandardTemplateReleaseApplyResponseV1Schema.safeParse(response)
					.success,
			).toBe(accepted);
			expect(validate(response), JSON.stringify(changedFields)).toBe(accepted);
		}
	}, 30_000);

	it("publishes the additive V2 fan-out response contract", () => {
		const artifacts = JSON.parse(generate());
		const operation =
			artifacts.standardTemplateReleaseOpenapiV2.paths[
				"/internal/ops/standard-template-releases/{releaseId}/apply-all"
			].post;
		expect(operation.operationId).toBe("applyStandardTemplateReleaseV2");
		const response = {
			schemaVersion: 2,
			releaseId: "release_01",
			templateId: "template_01",
			status: "partial",
			targets: [
				{
					agentId: "agent_01",
					status: "failed",
					configurationRevision: null,
					errorCode: "stale_revision",
					compatibility: {
						status: "unknown",
						agentId: "agent_01",
						configurationRevision: 7,
						targetImageDigest: `sha256:${"b".repeat(64)}`,
						reasonCode: "projection_missing",
					},
				},
			],
		};
		expect(
			StandardTemplateReleaseApplyAllResponseV2Schema.safeParse(response)
				.success,
		).toBe(true);
		expect(
			StandardTemplateReleaseApplyAllResponseV2Schema.safeParse({
				...response,
				targets: [{ ...response.targets[0], configurationRevision: 0 }],
			}).success,
		).toBe(false);
	});

	it("generates deterministic OpenAPI 3.1 and JSON Schema 2020-12", () => {
		const first = generate();
		const second = generate();
		expect(second).toBe(first);
		expect(first.endsWith("\n")).toBe(true);

		const artifacts = JSON.parse(first);
		const publication =
			artifacts.standardTemplateReleaseOpenapi.paths[
				"/internal/ops/standard-template-releases/{releaseId}/apply"
			].post;
		expect(publication.parameters).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					in: "path",
					name: "releaseId",
					required: true,
					schema: expect.objectContaining({
						type: "string",
						pattern: "^[A-Za-z0-9._~-]{1,128}$",
					}),
				}),
				expect.objectContaining({
					in: "header",
					name: "Idempotency-Key",
					required: true,
					schema: expect.objectContaining({ minLength: 1, maxLength: 128 }),
				}),
			]),
		);
		expect(
			publication.requestBody.content["application/json"].schema,
		).toMatchObject({
			type: "object",
			additionalProperties: false,
			required: ["schemaVersion"],
		});
		expect(JSON.stringify(publication)).not.toContain('"def":');
		expect(artifacts.openapi.openapi).toBe("3.1.0");
		expect(artifacts.openapi.paths).toEqual({});
		expect(Object.keys(artifacts.openapi.components.schemas).sort()).toEqual(
			schemaNames,
		);
		expect(
			artifacts.openapi.components.schemas.ProtocolErrorV1.properties.message,
		).toMatchObject({ minLength: 1, type: "string" });
		expect(
			artifacts.openapi.components.schemas.ProtocolErrorV1.properties.message,
		).not.toHaveProperty("$ref");
		expect(artifacts.jsonSchema.$schema).toBe(
			"https://json-schema.org/draft/2020-12/schema",
		);
		expect(Object.keys(artifacts.jsonSchema.$defs).sort()).toEqual(schemaNames);
		expect(first).not.toMatch(/toolVersion|\/Users\//);
		for (const artifact of Object.values(artifacts)) {
			expect(artifact).not.toHaveProperty("generatedAt");
			expect(artifact).not.toHaveProperty("info.generatedAt");
		}
		expect(artifacts.pilotBrowserOpenapi.openapi).toBe("3.1.0");
		expect(artifacts.pilotBrowserOpenapi.components.securitySchemes).toEqual(
			artifacts.pilotBrowserOpenapiV2.components.securitySchemes,
		);
		for (const path of [
			"/api/v1/audit",
			"/api/v1/audit/{auditId}",
			"/api/v2/audit",
			"/api/v2/audit/{auditId}",
		]) {
			expect(artifacts.pilotBrowserOpenapi.paths[path].get.security).toEqual([
				{ PlatformSession: [] },
				{ platformApiCredential: [] },
			]);
		}
		for (const path of [
			"/api/v3/admin/audit",
			"/api/v3/admin/audit/{auditId}",
			"/api/v4/admin/audit",
			"/api/v4/admin/audit/{auditId}",
		]) {
			expect(artifacts.pilotBrowserOpenapi.paths[path].get.security).toEqual([
				{ PlatformSession: [] },
			]);
		}
		// #2909：V1 响应不变，V2 入口才返回带显示名的投影。
		expect(
			artifacts.pilotBrowserOpenapi.paths["/api/v1/audit"].get.responses[200]
				.content["application/json"].schema,
		).toEqual({ $ref: "#/components/schemas/ScopedPlatformAuditPageV1" });
		expect(
			artifacts.pilotBrowserOpenapi.paths["/api/v4/admin/audit/{auditId}"].get
				.responses[200].content["application/json"].schema,
		).toEqual({ $ref: "#/components/schemas/ScopedPlatformAuditProjectionV2" });
		expect(
			artifacts.pilotBrowserOpenapi.components.schemas
				.ScopedPlatformAuditProjectionV1.properties,
		).not.toHaveProperty("agentDisplayName");
		// #2911：V1 状态响应只含 status，扫码可用性只在 V2 入口返回。
		expect(
			artifacts.pilotBrowserOpenapi.paths["/api/v1/agents/{agentId}/wecom-bot"]
				.get.responses[200].content["application/json"].schema,
		).toEqual({
			additionalProperties: false,
			properties: {
				status: {
					enum: [
						"not_configured",
						"callback",
						"verifying",
						"connected",
						"disconnected",
						"auth_failed",
					],
					type: "string",
				},
			},
			required: ["status"],
			type: "object",
		});
		expect(
			artifacts.pilotBrowserOpenapi.paths["/api/v2/agents/{agentId}/wecom-bot"]
				.get.responses[200].content["application/json"].schema,
		).toEqual({ $ref: "#/components/schemas/WecomBotConnectionProjectionV2" });
		expect(artifacts.pilotBrowserOpenapiV2.paths).not.toHaveProperty(
			"/api/v2/agents/{agentId}/wecom-bot",
		);
		// #3058：运维观测查询登记在 V1 浏览器产物，只接受平台会话；
		// 声明 strict 投影与稳定错误，不声明 500，部署未提供该查询时的 404 没有协议正文。
		const observability =
			artifacts.pilotBrowserOpenapi.paths["/api/v1/ops/observability"].get;
		expect(observability.operationId).toBe("getObservabilityStatus");
		expect(observability.security).toEqual([{ PlatformSession: [] }]);
		expect(observability).not.toHaveProperty("parameters");
		expect(Object.keys(observability.responses)).toEqual([
			"200",
			"401",
			"403",
			"404",
			"503",
		]);
		expect(
			observability.responses[200].content["application/json"].schema,
		).toEqual({ $ref: "#/components/schemas/ObservabilityStatusProjectionV1" });
		for (const status of ["401", "403", "503"])
			expect(
				observability.responses[status].content["application/json"].schema,
			).toEqual({ $ref: "#/components/schemas/PilotProtocolErrorV1" });
		expect(observability.responses[404]).not.toHaveProperty("content");
		expect(
			artifacts.pilotBrowserOpenapi.components.schemas
				.ObservabilityStatusProjectionV1,
		).toMatchObject({
			additionalProperties: false,
			required: [
				"schemaVersion",
				"service",
				"enabled",
				"state",
				"captureFailures",
				"exportFailures",
				"droppedLogs",
				"invalidRecords",
			],
		});
		expect(artifacts.pilotBrowserOpenapiV2.paths).not.toHaveProperty(
			"/api/v1/ops/observability",
		);
		expect(artifacts.pilotBrowserOpenapi.paths).toHaveProperty(
			"/api/v1/conversations/{conversationId}/messages",
		);
		expect(artifacts.pilotBrowserOpenapi.paths).toHaveProperty(
			"/api/v1/conversations/{conversationId}/events",
		);
		expect(Object.keys(artifacts.pilotBrowserOpenapiV2.paths)).toEqual([
			"/api/connection-installations",
			"/api/connection-installations/{authorizationId}",
			"/api/connection-installations/{authorizationId}/confirm",
			"/api/v2/admin/agent-applications",
			"/api/v2/admin/agent-applications/{applicationId}/decision",
			"/api/v2/admin/agents",
			"/api/v2/admin/agents/{agentId}",
			"/api/v2/admin/audit",
			"/api/v2/admin/deployment/file-limits",
			"/api/v2/admin/external-services",
			"/api/v2/admin/external-services/commands",
			"/api/v2/admin/users/{userId}/disable",
			"/api/v2/agent-applications",
			"/api/v2/agent-applications/model-candidates",
			"/api/v2/agent-applications/{applicationId}",
			"/api/v2/agent-applications/{applicationId}/withdraw",
			"/api/v2/agents",
			"/api/v2/agents/{agentId}",
			"/api/v2/agents/{agentId}/api-manage-grants/{userId}",
			"/api/v2/agents/{agentId}/api-use-grants/{userId}",
			"/api/v2/agents/{agentId}/application-managers/{applicationId}",
			"/api/v2/agents/{agentId}/application-use-grants/{applicationId}",
			"/api/v2/agents/{agentId}/channels/{channelId}/file-limits",
			"/api/v2/agents/{agentId}/commands",
			"/api/v2/agents/{agentId}/configuration",
			"/api/v2/agents/{agentId}/configuration/availability",
			"/api/v2/agents/{agentId}/configuration/saved-model",
			"/api/v2/agents/{agentId}/connection-association",
			"/api/v2/agents/{agentId}/creation-failure",
			"/api/v2/agents/{agentId}/default-relay-key",
			"/api/v2/agents/{agentId}/default-relay-key/candidates",
			"/api/v2/agents/{agentId}/default-relay-key/display-candidates",
			"/api/v2/agents/{agentId}/detail",
			"/api/v2/agents/{agentId}/feedback-summary",
			"/api/v2/agents/{agentId}/file-limits",
			"/api/v2/agents/{agentId}/lifecycle",
			"/api/v2/agents/{agentId}/maintenance-terminal/access",
			"/api/v2/agents/{agentId}/maintenance-terminal/socket",
			"/api/v2/agents/{agentId}/maintenance-terminal/ssh",
			"/api/v2/agents/{agentId}/personal-runtime",
			"/api/v2/agents/{agentId}/relay-authorization-services",
			"/api/v2/agents/{agentId}/relay-authorizations/{serviceId}",
			"/api/v2/agents/{agentId}/skills/current-version",
			"/api/v2/agents/{agentId}/state",
			"/api/v2/agents/{agentId}/versions/{agentVersion}/skills",
			"/api/v2/applications",
			"/api/v2/applications/{applicationId}",
			"/api/v2/applications/{applicationId}/credential-material-deliveries",
			"/api/v2/applications/{applicationId}/credential-material-deliveries/lookup",
			"/api/v2/applications/{applicationId}/credential-material-deliveries/{attemptId}",
			"/api/v2/applications/{applicationId}/credential-material-deliveries/{attemptId}/confirm",
			"/api/v2/applications/{applicationId}/credential-material-deliveries/{attemptId}/receive",
			"/api/v2/applications/{applicationId}/credentials",
			"/api/v2/applications/{applicationId}/credentials/{credentialId}",
			"/api/v2/applications/{applicationId}/material-grant",
			"/api/v2/applications/{applicationId}/material-grant/{principalType}/{principalId}",
			"/api/v2/conversations/{conversationId}",
			"/api/v2/conversations/{conversationId}/events",
			"/api/v2/conversations/{conversationId}/executions/{executionId}",
			"/api/v2/conversations/{conversationId}/executions/{executionId}/archive-recovery",
			"/api/v2/conversations/{conversationId}/executions/{executionId}/native-metadata",
			"/api/v2/conversations/{conversationId}/executions/{executionId}/runtime-evidence/{evidenceRef}",
			"/api/v2/conversations/{conversationId}/native-capability/invoke",
			"/api/v2/conversations/{conversationId}/native-capability/lookup",
			"/api/v2/deployment/configuration",
			"/api/v2/directory/search",
			"/api/v2/evaluation/analysis/{experimentId}",
			"/api/v2/evaluation/analysis/{experimentId}/samples/{sampleTaskId}",
			"/api/v2/evaluation/choices",
			"/api/v2/evaluation/datasets",
			"/api/v2/evaluation/datasets/{datasetId}/grants",
			"/api/v2/evaluation/datasets/{datasetId}/grants/{grantId}",
			"/api/v2/evaluation/datasets/{datasetId}/versions",
			"/api/v2/evaluation/datasets/{datasetId}/versions/{versionId}/confirm",
			"/api/v2/evaluation/datasets/{datasetId}/versions/{versionId}/content",
			"/api/v2/evaluation/experiments",
			"/api/v2/evaluation/experiments/{experimentId}",
			"/api/v2/evaluation/experiments/{experimentId}/cancel",
			"/api/v2/evaluation/history",
			"/api/v2/evaluation/scores/{scoreId}",
			"/api/v2/evaluation/scores/{scoreId}/content",
			"/api/v2/evaluation/scores/{scoreId}/human",
			"/api/v2/evaluation/scores/{scoreId}/review-context",
			"/api/v2/evaluation/scores/{scoreId}/reviews",
			"/api/v2/evaluation/worklist",
			"/api/v2/me/api-credentials",
			"/api/v2/me/api-credentials/{credentialId}",
			"/api/v2/me/api-identity",
			"/api/v2/me/conversations/recent",
			"/api/v2/me/external-runtime-targets",
			"/api/v2/me/external-service-authorizations",
			"/api/v2/me/relay-authorization-services",
			"/api/v2/me/relay-authorizations/{serviceId}",
			"/api/v2/me/relay-key",
			"/api/v2/me/workspace-snapshots",
			"/api/v2/ops/history",
			"/api/v2/ops/resources",
			"/api/v2/ops/tasks",
			"/api/v2/skills",
			"/api/v2/skills/imports",
			"/api/v2/skills/installations",
			"/api/v2/skills/installations/{installationId}",
			"/api/v2/skills/owned-versions",
			"/api/v2/skills/projects",
			"/api/v2/skills/projects/{projectId}",
			"/api/v2/skills/projects/{projectId}/content",
			"/api/v2/skills/projects/{projectId}/publications/{operationId}/recover",
			"/api/v2/skills/projects/{projectId}/versions",
			"/api/v2/skills/reviews",
			"/api/v2/skills/reviews/{skillVersionId}/content",
			"/api/v2/skills/versions",
			"/api/v2/skills/versions/{skillVersionId}",
			"/api/v2/skills/versions/{skillVersionId}/detail",
			"/api/v2/skills/versions/{skillVersionId}/review",
			"/api/v2/skills/versions/{skillVersionId}/revoke",
			"/api/v2/task-feedback/{executionId}",
			"/api/v2/workspace-snapshots",
			"/api/v2/workspace-snapshots/{snapshotId}",
			"/api/v3/deployment/configuration",
		]);
		const nativeCapability =
			artifacts.pilotBrowserOpenapiV2.paths[
				"/api/v2/conversations/{conversationId}/native-capability/invoke"
			].post;
		expect(nativeCapability.operationId).toBe("invokeNativeCapabilityV1");
		expect(
			nativeCapability.responses["202"].content["application/json"].schema
				.properties.outcome.enum,
		).toEqual(["accepted", "replayed"]);
		// #3035：目录搜索声明完整的查询参数与 strict 响应，依赖异常只声明 503。
		const directorySearch =
			artifacts.pilotBrowserOpenapiV2.paths["/api/v2/directory/search"].get;
		expect(directorySearch.operationId).toBe("searchDirectoryV2");
		expect(directorySearch.parameters).toEqual([
			{
				in: "query",
				name: "kind",
				required: true,
				schema: { enum: ["user", "organization"], type: "string" },
			},
			{
				in: "query",
				name: "q",
				schema: { default: "", maxLength: 120, type: "string" },
			},
			{
				in: "query",
				name: "limit",
				schema: { default: 20, maximum: 50, minimum: 1, type: "integer" },
			},
			{
				in: "query",
				name: "ids",
				schema: { pattern: "^[^,]*(?:,[^,]*){0,49}$", type: "string" },
			},
		]);
		expect(Object.keys(directorySearch.responses)).toEqual([
			"200",
			"400",
			"401",
			"403",
			"503",
		]);
		expect(
			directorySearch.responses[200].content["application/json"].schema,
		).toEqual({ $ref: "#/components/schemas/DirectorySearchResponseV1" });
		expect(
			artifacts.pilotBrowserOpenapiV2.components.schemas
				.DirectorySearchResponseV1,
		).toMatchObject({
			additionalProperties: false,
			required: ["items", "query", "kind"],
		});
		expect(
			artifacts.pilotBrowserOpenapiV2.components.schemas.DirectorySearchItemV1,
		).toMatchObject({
			additionalProperties: false,
			required: ["kind", "canonicalId", "displayName"],
		});
		for (const path of [
			"/api/v2/admin/agents/{agentId}",
			"/api/v2/agents/{agentId}/creation-failure",
			"/api/v2/agents/{agentId}/detail",
			"/api/v2/directory/search",
			"/api/v2/skills",
			"/api/v2/skills/installations",
			"/api/v2/skills/owned-versions",
			"/api/v2/skills/projects/{projectId}/content",
			"/api/v2/skills/reviews",
			"/api/v2/skills/reviews/{skillVersionId}/content",
			"/api/v2/skills/versions/{skillVersionId}",
			"/api/v2/skills/versions/{skillVersionId}/detail",
		]) {
			expect(artifacts.pilotBrowserOpenapiV2.paths[path].get.security).toEqual([
				{ PlatformSession: [] },
			]);
		}
		// #2906 内容保存与网页发布只接受平台会话并要求幂等键。
		for (const [path, method] of [
			["/api/v2/skills/projects/{projectId}/content", "put"],
			["/api/v2/skills/projects/{projectId}/versions", "post"],
		] as const) {
			const operation = artifacts.pilotBrowserOpenapiV2.paths[path][method];
			expect(operation.security).toEqual([{ PlatformSession: [] }]);
			expect(
				operation.parameters.filter(
					(parameter: { in: string }) => parameter.in === "header",
				),
			).toEqual([
				expect.objectContaining({ name: "Idempotency-Key", required: true }),
			]);
		}
		const recent =
			artifacts.pilotBrowserOpenapiV2.paths["/api/v2/me/conversations/recent"]
				.get;
		expect(recent.operationId).toBe("listRecentPersonalConversationsV2");
		expect(recent.security).toEqual([{ PlatformSession: [] }]);
		expect(artifacts.pilotBrowserOpenapiV2.components.securitySchemes).toEqual({
			...artifacts.platformAuthOpenapi.components.securitySchemes,
			platformApiCredential: { type: "http", scheme: "bearer" },
		});
		expect(
			artifacts.pilotBrowserOpenapiV2.paths["/api/v2/agents"].get.security,
		).toEqual([{ PlatformSession: [] }, { platformApiCredential: [] }]);
		expect(
			recent.responses[200].content["application/json"].schema.properties.items
				.items.properties.schemaVersion.const,
		).toBe(1);
		expect(artifacts.pilotBrowserOpenapiV2.components.schemas).toHaveProperty(
			"PlatformAuditProjectionV2",
		);
		expect(artifacts.pilotSseJsonSchema.$defs).toHaveProperty(
			"ConversationSseMessageV1",
		);
		expect(artifacts.pilotSseJsonSchema.$defs).toHaveProperty(
			"HeartbeatSignalV1",
		);
		expect(
			Object.keys(artifacts.pilotDelegatedJsonSchema.$defs).sort(),
		).toEqual([
			"DelegatedActionErrorV1",
			"DelegatedActionRequestV1",
			"DelegatedActionResultV1",
			"ExecutionGrantClaimsV1",
			"ExecutionGrantCommandV1",
			"ExecutionGrantV1",
		]);
		expect(
			artifacts.pilotDelegatedJsonSchema.$defs.ExecutionGrantClaimsV1.required,
		).toEqual(expect.arrayContaining(["sessionGeneration", "allowedCommands"]));
		expect(
			artifacts.pilotDelegatedJsonSchema.$defs.ExecutionGrantCommandV1.enum,
		).toEqual(expect.arrayContaining(["generation.cancel", "tool.invoke"]));
		expect(artifacts.pilotDelegatedOpenapi.openapi).toBe("3.1.0");
		expect(artifacts.pilotDelegatedOpenapi.paths).toHaveProperty(
			"/internal/v1/delegated-actions.post",
		);
		expect(
			artifacts.pilotDelegatedOpenapi.paths["/internal/v1/delegated-actions"]
				.post.responses,
		).toHaveProperty("503");
		expect(artifacts.pilotDirectJsonSchema.$id).toContain(
			"pilot-direct.v1.schema.json",
		);
		expect(artifacts.pilotDirectJsonSchema.$defs).toHaveProperty(
			"DirectActionResultV1",
		);
		expect(artifacts.pilotDirectOpenapi.openapi).toBe("3.1.0");
		expect(artifacts.pilotDirectOpenapi.paths).toHaveProperty(
			"/api/v1/actions.post",
		);
		expect(artifacts.pilotDirectOpenapi.security).toEqual([
			{ PrincipalBearer: [] },
		]);
		expect(
			artifacts.pilotDirectOpenapi.components.securitySchemes.PrincipalBearer,
		).toEqual({ type: "http", scheme: "bearer" });
		expect(artifacts.kubernetesWorkloadJsonSchema.$schema).toBe(
			"https://json-schema.org/draft/2020-12/schema",
		);
		expect(artifacts.kubernetesWorkloadJsonSchema.$defs).toHaveProperty(
			"AgentWorkloadDesiredV1",
		);
		expect(artifacts.kubernetesWorkloadJsonSchema.$defs).toHaveProperty(
			"WorkloadCleanupResultV1",
		);
		expect(artifacts.registryManifestJsonSchema.$schema).toBe(
			"https://json-schema.org/draft/2020-12/schema",
		);
		expect(artifacts.registryManifestJsonSchema.$defs).toHaveProperty(
			"ImageRegistryAdmissionResultV1",
		);
		expect(artifacts.registryManifestJsonSchema.$defs).toHaveProperty(
			"RuntimeManifestV1",
		);
		expect(artifacts.secretLifecycleJsonSchema.$schema).toBe(
			"https://json-schema.org/draft/2020-12/schema",
		);
		expect(artifacts.secretLifecycleJsonSchema.$defs).toHaveProperty(
			"PlatformSecretRecordV1",
		);
		expect(artifacts.secretLifecycleJsonSchema.$defs).toHaveProperty(
			"SecretEncryptionKeySetV1",
		);
		expect(artifacts.workerResultJsonSchema.$schema).toBe(
			"https://json-schema.org/draft/2020-12/schema",
		);
		expect(Object.keys(artifacts.workerResultJsonSchema.$defs)).toEqual([
			"WorkerWorkloadErrorV1",
			"WorkerWorkloadExpectedRevisionV1",
			"WorkerWorkloadResultV1",
		]);
		expect(artifacts.runtimeOpenapi.openapi).toBe("3.1.0");
		expect(artifacts.runtimeOpenapi.security).toEqual([
			{ RuntimeServiceBearer: [] },
		]);
		expect(
			artifacts.runtimeOpenapi.components.securitySchemes.RuntimeServiceBearer,
		).toEqual({ type: "http", scheme: "bearer" });
		expect(Object.keys(artifacts.runtimeOpenapi.paths).sort()).toEqual([
			"/internal/runtime/v1/capabilities",
			"/internal/runtime/v1/events/replay",
			"/internal/runtime/v1/events/stream",
			"/internal/runtime/v1/generations/cancel",
			"/internal/runtime/v1/instructions",
			"/internal/runtime/v1/skills",
			"/internal/runtime/v1/skills/resources",
			"/internal/runtime/v1/status",
			"/internal/runtime/v1/stops",
			"/internal/runtime/v1/turns",
		]);
		expect(Object.keys(artifacts.runtimeOpenapiV2.paths)).toEqual([
			"/internal/runtime/v2/status",
			"/internal/runtime/v2/turns",
		]);
		expect(
			artifacts.runtimeOpenapiV2.components.schemas.RuntimeSubmitTurnRequestV2
				.properties.selection,
		).toBeDefined();
		expect(
			artifacts.runtimeOpenapiV2.components.schemas.RuntimeSubmitTurnRequestV2
				.required,
		).toContain("selection");
		expect(JSON.stringify(artifacts.runtimeOpenapi)).not.toMatch(
			/nativeSessionRef|RuntimeDriver/,
		);
		for (const path of Object.values(artifacts.runtimeOpenapi.paths) as Array<{
			post: { responses: Record<string, unknown> };
		}>) {
			expect(Object.keys(path.post.responses).sort()).toEqual([
				"200",
				"400",
				"401",
				"403",
				"404",
				"409",
				"500",
				"503",
			]);
		}
		expect(Object.keys(artifacts.runtimeJsonSchema.$defs)).toEqual(
			expect.arrayContaining([
				"RuntimeDriverCommandV1",
				"RuntimeEventV1",
				"RuntimeSubmitTurnRequestV1",
			]),
		);
		expect(Object.keys(artifacts.runtimeJsonSchemaV2.$defs)).toEqual(
			expect.arrayContaining([
				"RuntimeDriverSubmitTurnCommandV2",
				"RuntimeSelectionV1",
				"RuntimeSubmitTurnRequestV2",
			]),
		);

		const ajv = new Ajv2020({ strict: true });
		ajv.addFormat("date-time", true);
		ajv.addSchema(artifacts.jsonSchema);
		const validate = ajv.compile({
			$ref: `${artifacts.jsonSchema.$id}#/$defs/ProtocolErrorV1`,
		});
		expect(
			validate({
				schemaVersion: 1,
				code: "RUNTIME_UNAVAILABLE",
				message: "Runtime is temporarily unavailable",
				retryable: true,
				traceId: "01JQY7K9M4N6P8R2T3V5W7X9ZA",
			}),
		).toBe(true);
		const validateTimestamp = ajv.compile({
			$ref: `${artifacts.jsonSchema.$id}#/$defs/Rfc3339TimestampV1`,
		});
		expect(validateTimestamp("2026-12-31T23:59:60Z")).toBe(true);
		expect(validateTimestamp("2026-08-28t03:00:00z")).toBe(true);
		ajv.addSchema(artifacts.pilotSseJsonSchema);
		const validateHeartbeat = ajv.compile({
			$ref: `${artifacts.pilotSseJsonSchema.$id}#/$defs/HeartbeatSignalV1`,
		});
		expect(
			validateHeartbeat({
				schemaVersion: 1,
				kind: "control",
				type: "heartbeat",
				occurredAt: "2026-08-28T10:00:00Z",
			}),
		).toBe(true);
		ajv.addSchema(artifacts.pilotDelegatedJsonSchema);
		for (const name of Object.keys(artifacts.pilotDelegatedJsonSchema.$defs)) {
			expect(() =>
				ajv.compile({
					$ref: `${artifacts.pilotDelegatedJsonSchema.$id}#/$defs/${name}`,
				}),
			).not.toThrow();
		}
		ajv.addSchema(artifacts.kubernetesWorkloadJsonSchema);
		for (const name of Object.keys(
			artifacts.kubernetesWorkloadJsonSchema.$defs,
		)) {
			expect(() =>
				ajv.compile({
					$ref: `${artifacts.kubernetesWorkloadJsonSchema.$id}#/$defs/${name}`,
				}),
			).not.toThrow();
		}
		ajv.addSchema(artifacts.registryManifestJsonSchema);
		const validateDigest = ajv.compile({
			$ref: `${artifacts.registryManifestJsonSchema.$id}#/$defs/ImmutableOciDigestV1`,
		});
		expect(validateDigest(`sha256:${"a".repeat(64)}`)).toBe(true);
		const validateManifest = ajv.compile({
			$ref: `${artifacts.registryManifestJsonSchema.$id}#/$defs/RuntimeManifestV1`,
		});
		expect(
			validateManifest({
				schemaVersion: 1,
				interactionMode: "platform-adapter",
				protocol: "acp",
				service: { port: 8080 },
				health: { path: "/healthz" },
				capabilities: { modelSelection: true },
			}),
		).toBe(true);
		expect(
			validateManifest({
				schemaVersion: 1,
				interactionMode: "self-managed",
				service: { port: 8080 },
				health: { path: "/healthz" },
				capabilities: { connection: true },
			}),
		).toBe(true);
		ajv.addSchema(artifacts.secretLifecycleJsonSchema);
		for (const name of Object.keys(artifacts.secretLifecycleJsonSchema.$defs)) {
			expect(() =>
				ajv.compile({
					$ref: `${artifacts.secretLifecycleJsonSchema.$id}#/$defs/${name}`,
				}),
			).not.toThrow();
		}
		ajv.addSchema(artifacts.workerResultJsonSchema);
		for (const name of Object.keys(artifacts.workerResultJsonSchema.$defs)) {
			expect(() =>
				ajv.compile({
					$ref: `${artifacts.workerResultJsonSchema.$id}#/$defs/${name}`,
				}),
			).not.toThrow();
		}
		ajv.addSchema(artifacts.runtimeJsonSchema);
		const validateRuntimeEvent = ajv.compile({
			$ref: `${artifacts.runtimeJsonSchema.$id}#/$defs/RuntimeEventV1`,
		});
		expect(
			validateRuntimeEvent({
				schemaVersion: 1,
				adapterEventKey: "event-1",
				executionId: "execution-1",
				cursor: "cursor-1",
				occurredAt: "2026-08-28T10:00:00Z",
				type: "status",
				payload: { status: "running" },
			}),
		).toBe(true);
		ajv.addSchema(artifacts.runtimeJsonSchemaV2);
		for (const name of Object.keys(artifacts.runtimeJsonSchemaV2.$defs)) {
			expect(() =>
				ajv.compile({
					$ref: `${artifacts.runtimeJsonSchemaV2.$id}#/$defs/${name}`,
				}),
			).not.toThrow();
		}
	}, 60_000);

	it("rejects deliberately stale committed artifacts", async () => {
		const root = await mkdtemp(
			resolve(tmpdir(), "agent-infra-stale-contracts-"),
		);
		try {
			await mkdir(resolve(root, "json-schema"), { recursive: true });
			await mkdir(resolve(root, "openapi"), { recursive: true });
			await writeFile(
				resolve(root, "json-schema/common.v1.schema.json"),
				"{}\n",
			);
			await writeFile(resolve(root, "openapi/common.v1.openapi.json"), "{}\n");

			const result = spawnSync(
				process.execPath,
				[generatorPath, "--check", "--root", root],
				{ encoding: "utf8" },
			);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("Generated contract artifacts are stale");
			expect(result.stderr).toContain("pilot-delegated.v1.schema.json");
			expect(result.stderr).toContain("pilot-delegated.v1.openapi.json");
			expect(result.stderr).toContain("pilot-browser.v2.openapi.json");
			expect(result.stderr).toContain("registry-manifest.v1.schema.json");
			expect(result.stderr).toContain("runtime.v2.schema.json");
			expect(result.stderr).toContain("runtime-host.v2.openapi.json");
		} finally {
			await rm(root, { recursive: true });
		}
	}, 30_000);
});

it("publishes checkpoint parameters as JSON Schema and requires sandbox bearer authentication", async () => {
	const artifact = JSON.parse(
		await readFile(
			new URL("../artifacts/openapi/files.v1.openapi.json", import.meta.url),
			"utf8",
		),
	);
	const paths = Object.entries(
		artifact.paths as Record<
			string,
			Record<
				string,
				{
					parameters: {
						name: string;
						in: string;
						required?: boolean;
						schema: object;
					}[];
					security: unknown;
				}
			>
		>,
	).filter(([path]) => path.includes("/checkpoints/"));
	expect(paths).toHaveLength(3);
	expect(artifact.components.securitySchemes.WorkspaceCheckpointBearer).toEqual(
		{ type: "http", scheme: "bearer" },
	);
	const ajv = new Ajv2020({ strict: true, validateFormats: false });
	const archiveHeader = "X-Platform-Archive-Pod-Uid";
	for (const [path, operations] of paths) {
		for (const [method, operation] of Object.entries(operations)) {
			const write = method !== "get";
			expect(operation.security).toEqual([{ WorkspaceCheckpointBearer: [] }]);
			expect(operation.parameters.map(({ name }) => name)).not.toContain(
				"Authorization",
			);
			const expectedParameters = [
				"conversationId",
				"purpose",
				"X-Platform-Checkpoint-Operation",
				...(path.endsWith("/parts/{part}") ? ["part"] : []),
				...(method === "put" ? ["Content-Length"] : []),
				...(write ? [archiveHeader] : []),
			];
			expect(operation.parameters.map(({ name }) => name).sort()).toEqual(
				expectedParameters.sort(),
			);
			for (const parameter of operation.parameters) {
				const validate = ajv.compile(parameter.schema);
				if (parameter.name === archiveHeader) {
					expect(parameter.in).toBe("header");
					expect([false, undefined]).toContain(parameter.required);
					expect(validate("bad-pod-uid")).toBe(false);
					expect(validate("8ff4bb2e-402a-4748-856d-467257d17e0b")).toBe(true);
					continue;
				}
				expect(parameter.required).toBe(true);
				if (parameter.name === "purpose") {
					expect(validate("restore")).toBe(!write);
					expect(validate("round")).toBe(write);
					expect(validate("lifecycle")).toBe(write);
					expect(validate("archive")).toBe(write);
					expect(validate("unrecognized")).toBe(false);
				}
			}
		}
	}
});
