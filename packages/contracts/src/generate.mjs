import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { createDocument } from "zod-openapi";
import { connectionRegistrationOwnerOpenApiPathsV1 } from "./connection-registration-owner.ts";
import {
	EnterpriseDirectorySnapshotV1Schema,
	EnterpriseDirectorySnapshotV2Schema,
	EnterpriseDirectorySnapshotV3Schema,
	enterpriseDirectoryOpenApiPathsV1,
	enterpriseDirectoryOpenApiPathsV2,
	enterpriseDirectoryOpenApiPathsV3,
} from "./enterprise-directory.ts";
import {
	fileExchangeOpenApiPathsV1,
	fileOpenApiPathsV1,
	fileSchemasV1,
	runtimeFileExchangeOpenApiPathsV1,
	WorkspaceCheckpointHostRequestV1Schema,
	WorkspaceCheckpointHostResponseV1Schema,
	workspaceCheckpointFilePathsV1,
	workspaceCheckpointFileSecurityV1,
	workspaceCheckpointHostControlPathV1,
	workspaceCheckpointHostResponseLimitBytesV1,
} from "./files.ts";
import {
	IdempotencyKeyV1Schema,
	OpaqueCursorV1Schema,
	OpaqueIdV1Schema,
	ProtocolErrorV1Schema,
	RequestIdV1Schema,
	RetryableV1Schema,
	Rfc3339TimestampV1Schema,
	SchemaVersionV1Schema,
	TraceIdV1Schema,
} from "./index.ts";
import {
	agentCreationFailureOpenApiPathsV1,
	agentCreationFailureSchemasV1,
	agentDetailOpenApiPathsV1,
	agentDetailSchemasV1,
	directorySearchOpenApiPathsV1,
	directorySearchSchemasV1,
	nativeCapabilityInvocationOpenApiPathsV1,
	nativeCapabilityInvocationSchemasV1,
	nativeMetadataOpenApiPathsV1,
	nativeMetadataSchemasV1,
	observabilityOpenApiPathsV1,
	observabilitySchemasV1,
	operationsResourceOpenApiPathsV2,
	operationsResourceSchemasV2,
	operationsTaskOpenApiPathsV2,
	pilotBrowserOpenApiPathsV1,
	pilotBrowserOpenApiPathsV2,
	pilotBrowserOpenApiPathsV3,
	pilotBrowserSchemasV1,
	pilotBrowserSchemasV2,
	pilotBrowserSseOpenApiPathsV1,
	pilotDelegatedOpenApiPathsV1,
	pilotDelegatedSchemasV1,
	pilotDirectOpenApiPathsV1,
	pilotDirectSchemasV1,
	pilotOperationOpenApiPathsV2,
	pilotOperationSchemasV2,
	pilotOperationSseSchemasV2,
	pilotScopedAuditOpenApiPathsV1,
	pilotScopedAuditOpenApiPathsV2,
	pilotScopedAuditSchemasV1,
	pilotScopedAuditSchemasV2,
	pilotSseSchemasV1,
	pilotTaskOpenApiPathsV1,
	pilotTaskSchemasV1,
	runtimeEvidenceOpenApiPathsV1,
	runtimeEvidenceSchemasV1,
	sessionComputeRecoveryOpenApiPathsV1,
	skillHubAgentBindingOpenApiPathsV1,
	skillHubAgentBindingSchemasV1,
	skillHubImportOpenApiPathsV1,
	skillHubImportSchemasV1,
	skillHubInstallationOpenApiPathsV1,
	skillHubInstallationSchemasV1,
	skillHubProjectContentOpenApiPathsV1,
	skillHubProjectContentSchemasV1,
	skillHubProjectOpenApiPathsV1,
	skillHubProjectSchemasV1,
	skillHubPublicationOpenApiPathsV1,
	skillHubPublicationSchemasV1,
	skillHubReadOpenApiPathsV1,
	skillHubReadSchemasV1,
	skillHubReviewOpenApiPathsV1,
	skillHubReviewSchemasV1,
	skillHubVersionDetailOpenApiPathsV1,
	skillHubVersionDetailSchemasV1,
	standardTemplateReleaseOpenApiPathsV1,
	standardTemplateReleaseOpenApiPathsV2,
	templatePublicationOpenApiPathsV1,
	wecomBotConnectionOpenApiPathsV2,
	wecomBotConnectionSchemasV2,
} from "./pilot/index.ts";
import {
	platformAuthOpenApiPathsV1,
	platformAuthOpenApiPathsV2,
} from "./platform-auth.ts";
import {
	BrowserCapabilityAvailableV1Schema,
	BrowserCapabilityConformanceReceiptV1Schema,
	BrowserCapabilityDeclarationV1Schema,
	BrowserCapabilityDiscoveryRequestV1Schema,
	BrowserCapabilityErrorV1Schema,
	BrowserCapabilityProjectionV1Schema,
	BrowserCapabilityProvenanceV1Schema,
	BrowserCapabilityUnavailableV1Schema,
	browserCapabilityOpenApiPathsV1,
} from "./runtime/browser-capability.ts";
import {
	ExecutorInstanceAdoptionReadV2Schema,
	ExecutorInstanceAdoptionV2Schema,
	RuntimeCapabilitiesRequestV1Schema,
	RuntimeCapabilitiesResponseV1Schema,
	RuntimeDriverV1SchemaDefinitions,
	RuntimeDriverV2SchemaDefinitions,
	RuntimeEventAckRequestV4Schema,
	RuntimeEventAckResponseV4Schema,
	RuntimeEventReadRequestV4Schema,
	RuntimeEventReplayResponseV4Schema,
	RuntimeEventSchema,
	RuntimeEventV1Schema,
	RuntimeEventV1SchemaDefinitions,
	RuntimeEventV2SchemaDefinitions,
	RuntimeGenerationCancelRequestV1Schema,
	RuntimeGrantV2SchemaDefinitions,
	RuntimeHostV1SchemaDefinitions,
	RuntimeHostV2SchemaDefinitions,
	RuntimeHostV3SchemaDefinitions,
	RuntimeHostV4SchemaDefinitions,
	RuntimeHostV5SchemaDefinitions,
	RuntimeHostV6SchemaDefinitions,
	RuntimeLegacyMigrationV1SchemaDefinitions,
	RuntimeModelConfigurationV3Schema,
	RuntimeModelConfigurationV4Schema,
	RuntimeNativeMetadataV1SchemaDefinitions,
	RuntimeOperationResponseV1Schema,
	RuntimeOperationResponseV2Schema,
	RuntimeOperationResponseV4Schema,
	RuntimeOperationResponseV5Schema,
	RuntimeOriginalAdmissionCheckV1SchemaDefinitions,
	RuntimeReplayRequestV1Schema,
	RuntimeRestoreExecutionKeyResponseV4Schema,
	RuntimeRestoreExecutionKeyResponseV5Schema,
	RuntimeRestoreExecutionKeyTransportV4Schema,
	RuntimeRestoreExecutionKeyTransportV5Schema,
	RuntimeSkillDirectoryRequestV1Schema,
	RuntimeSkillDirectoryResponseV1Schema,
	RuntimeSkillEvidenceNegotiationV1Schema,
	RuntimeSkillResourceReadRequestV1Schema,
	RuntimeSkillResourceReadResponseV1Schema,
	RuntimeStatusRequestV1Schema,
	RuntimeStatusRequestV2Schema,
	RuntimeStatusResponseV1Schema,
	RuntimeStatusResponseV2Schema,
	RuntimeStopRequestV1Schema,
	RuntimeSubmitTurnRequestV1Schema,
	RuntimeSubmitTurnRequestV2Schema,
	RuntimeSupplementRequestV1Schema,
	runtimeNativeCommandRefusalHeader,
	runtimeNativeCommandRefusalReasonHeader,
	runtimeSkillEvidenceNegotiationPath,
	SessionInstanceEvidenceV1Schema,
	SessionInstanceReadRequestV1Schema,
	SessionVolumeUsageV1Schema,
	sessionVolumePodUidHeader,
	sessionVolumeUsagePath,
	WorkloadReadinessRequestV1Schema,
	WorkloadReadinessRequestV2Schema,
	WorkloadReadinessResponseV1Schema,
	WorkloadReadinessResponseV2Schema,
	WorkloadReadinessV1SchemaDefinitions,
	WorkloadReadinessV2SchemaDefinitions,
	workloadReadinessV2Path,
} from "./runtime/index.ts";
import {
	ConnectionInstallationV1SchemaDefinitions,
	connectionInstallationAdministrationOpenApiPathsV1,
	connectionInstallationOpenApiPathsV1,
} from "./runtime/installation.ts";
import { RuntimeOAuthV1SchemaDefinitions } from "./runtime/oauth.ts";
import { P3PreflightV1SchemaDefinitions } from "./runtime/p3-preflight-v1.ts";
import {
	kubernetesWorkloadSchemasV1,
	registryManifestSchemasV1,
	secretLifecycleSchemasV1,
	workerResultSchemasV1,
} from "./workload/index.ts";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const command = process.argv[2];
const rootOption = process.argv.indexOf("--root");

import { previewCandidateDecisionOpenApiPathsV1 } from "./runtime/preview-candidate-decision.ts";

const artifactRoot =
	rootOption === -1
		? resolve(packageRoot, "artifacts")
		: resolve(process.argv[rootOption + 1] ?? "");
if (rootOption !== -1 && !process.argv[rootOption + 1]) {
	throw new Error("--root requires a directory");
}
const artifactPaths = {
	connectionInstallationAdministrationOpenapi: resolve(
		artifactRoot,
		"openapi/connection-installation-administration.v1.openapi.json",
	),
	runtimeOAuthJsonSchema: resolve(
		artifactRoot,
		"json-schema/runtime-oauth.v1.schema.json",
	),
	runtimeOAuthOpenapi: resolve(
		artifactRoot,
		"openapi/runtime-oauth.v1.openapi.json",
	),
	browserCapabilityJsonSchema: resolve(
		artifactRoot,
		"json-schema/browser-capability.v1.schema.json",
	),
	previewCandidateDecisionOpenapi: resolve(
		artifactRoot,
		"openapi/preview-candidate-decision.v1.openapi.json",
	),
	browserCapabilityOpenapi: resolve(
		artifactRoot,
		"openapi/browser-capability.v1.openapi.json",
	),
	enterpriseDirectoryOpenapi: resolve(
		artifactRoot,
		"openapi/enterprise-directory.v1.openapi.json",
	),
	enterpriseDirectoryOpenapiV2: resolve(
		artifactRoot,
		"openapi/enterprise-directory.v2.openapi.json",
	),
	enterpriseDirectoryOpenapiV3: resolve(
		artifactRoot,
		"openapi/enterprise-directory.v3.openapi.json",
	),
	platformAuthOpenapi: resolve(
		artifactRoot,
		"openapi/platform-auth.v1.openapi.json",
	),
	connectionRegistrationOwnerOpenapi: resolve(
		artifactRoot,
		"openapi/connection-registration-owner.v1.openapi.json",
	),
	platformAuthOpenapiV2: resolve(
		artifactRoot,
		"openapi/platform-auth.v2.openapi.json",
	),
	standardTemplateReleaseOpenapi: resolve(
		artifactRoot,
		"openapi/standard-template-release.v1.openapi.json",
	),
	sessionComputeRecoveryOpenapiV1: resolve(
		artifactRoot,
		"openapi/session-compute-recovery.v1.openapi.json",
	),
	templatePublicationOpenapiV1: resolve(
		artifactRoot,
		"openapi/template-publication.v1.openapi.json",
	),
	standardTemplateReleaseOpenapiV2: resolve(
		artifactRoot,
		"openapi/standard-template-release.v2.openapi.json",
	),
	pilotSseJsonSchemaV2: resolve(
		artifactRoot,
		"json-schema/pilot-sse.v2.schema.json",
	),
	runtimeJsonSchemaV3: resolve(
		artifactRoot,
		"json-schema/runtime.v3.schema.json",
	),
	runtimeJsonSchemaV4: resolve(
		artifactRoot,
		"json-schema/runtime.v4.schema.json",
	),
	runtimeJsonSchemaV5: resolve(
		artifactRoot,
		"json-schema/runtime.v5.schema.json",
	),
	runtimeJsonSchemaV6: resolve(
		artifactRoot,
		"json-schema/runtime.v6.schema.json",
	),
	runtimeOpenapiV6: resolve(
		artifactRoot,
		"openapi/runtime-host.v6.openapi.json",
	),
	runtimeOpenapiV3: resolve(
		artifactRoot,
		"openapi/runtime-host.v3.openapi.json",
	),
	runtimeOpenapiV4: resolve(
		artifactRoot,
		"openapi/runtime-host.v4.openapi.json",
	),
	runtimeOpenapiV5: resolve(
		artifactRoot,
		"openapi/runtime-host.v5.openapi.json",
	),
	readinessJsonSchema: resolve(
		artifactRoot,
		"json-schema/runtime-readiness.v1.schema.json",
	),
	readinessOpenapi: resolve(
		artifactRoot,
		"openapi/runtime-readiness.v1.openapi.json",
	),
	readinessV2JsonSchema: resolve(
		artifactRoot,
		"json-schema/runtime-readiness.v2.schema.json",
	),
	readinessV2Openapi: resolve(
		artifactRoot,
		"openapi/runtime-readiness.v2.openapi.json",
	),
	fileJsonSchema: resolve(artifactRoot, "json-schema/files.v1.schema.json"),
	fileOpenapi: resolve(artifactRoot, "openapi/files.v1.openapi.json"),
	jsonSchema: resolve(artifactRoot, "json-schema/common.v1.schema.json"),
	openapi: resolve(artifactRoot, "openapi/common.v1.openapi.json"),
	pilotBrowserOpenapi: resolve(
		artifactRoot,
		"openapi/pilot-browser.v1.openapi.json",
	),
	pilotBrowserOpenapiV2: resolve(
		artifactRoot,
		"openapi/pilot-browser.v2.openapi.json",
	),
	pilotDelegatedJsonSchema: resolve(
		artifactRoot,
		"json-schema/pilot-delegated.v1.schema.json",
	),
	pilotDelegatedOpenapi: resolve(
		artifactRoot,
		"openapi/pilot-delegated.v1.openapi.json",
	),
	pilotDirectJsonSchema: resolve(
		artifactRoot,
		"json-schema/pilot-direct.v1.schema.json",
	),
	pilotDirectOpenapi: resolve(
		artifactRoot,
		"openapi/pilot-direct.v1.openapi.json",
	),
	pilotSseJsonSchema: resolve(
		artifactRoot,
		"json-schema/pilot-sse.v1.schema.json",
	),
	registryManifestJsonSchema: resolve(
		artifactRoot,
		"json-schema/registry-manifest.v1.schema.json",
	),
	kubernetesWorkloadJsonSchema: resolve(
		artifactRoot,
		"json-schema/kubernetes-workload.v1.schema.json",
	),
	secretLifecycleJsonSchema: resolve(
		artifactRoot,
		"json-schema/secret-lifecycle.v1.schema.json",
	),
	workerResultJsonSchema: resolve(
		artifactRoot,
		"json-schema/worker-result.v1.schema.json",
	),
	runtimeJsonSchema: resolve(
		artifactRoot,
		"json-schema/runtime.v1.schema.json",
	),
	runtimeNativeMetadataJsonSchema: resolve(
		artifactRoot,
		"json-schema/runtime-native-metadata.v1.schema.json",
	),
	runtimeOriginalAdmissionCheckJsonSchema: resolve(
		artifactRoot,
		"json-schema/runtime-original-admission-check.v1.schema.json",
	),
	runtimeJsonSchemaV2: resolve(
		artifactRoot,
		"json-schema/runtime.v2.schema.json",
	),
	runtimeConfigurationJsonSchemaV3: resolve(
		artifactRoot,
		"json-schema/runtime-configuration.v3.schema.json",
	),
	runtimeConfigurationJsonSchemaV4: resolve(
		artifactRoot,
		"json-schema/runtime-configuration.v4.schema.json",
	),
	runtimeP3PreflightJsonSchemaV1: resolve(
		artifactRoot,
		"json-schema/runtime-p3-preflight.v1.schema.json",
	),
	runtimeP3PreflightOpenapiV1: resolve(
		artifactRoot,
		"openapi/runtime-host-p3-preflight.v1.openapi.json",
	),
	runtimeOpenapi: resolve(artifactRoot, "openapi/runtime-host.v1.openapi.json"),
	runtimeOpenapiV2: resolve(
		artifactRoot,
		"openapi/runtime-host.v2.openapi.json",
	),
};
const schemas = {
	IdempotencyKeyV1: IdempotencyKeyV1Schema,
	OpaqueCursorV1: OpaqueCursorV1Schema,
	OpaqueIdV1: OpaqueIdV1Schema,
	ProtocolErrorV1: ProtocolErrorV1Schema,
	RequestIdV1: RequestIdV1Schema,
	RetryableV1: RetryableV1Schema,
	Rfc3339TimestampV1: Rfc3339TimestampV1Schema,
	SchemaVersionV1: SchemaVersionV1Schema,
	TraceIdV1: TraceIdV1Schema,
};

function withoutSchemaDialect(schema) {
	const { $schema: _schema, ...definition } = schema;
	return definition;
}

function rebaseDefinitionRefs(value, definitionName) {
	if (Array.isArray(value)) {
		return value.map((entry) => rebaseDefinitionRefs(entry, definitionName));
	}
	if (value === null || typeof value !== "object") return value;
	const definitionPointer = definitionName
		.replaceAll("~", "~0")
		.replaceAll("/", "~1");
	return Object.fromEntries(
		Object.entries(value).map(([key, entry]) => [
			key,
			key === "$ref" &&
			typeof entry === "string" &&
			entry.startsWith("#/$defs/")
				? `#/$defs/${definitionPointer}/$defs/${entry.slice("#/$defs/".length)}`
				: rebaseDefinitionRefs(entry, definitionName),
		]),
	);
}

function sortKeys(value) {
	if (Array.isArray(value)) return value.map(sortKeys);
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value)
			.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
			.map(([key, entry]) => [key, sortKeys(entry)]),
	);
}

function serialize(value) {
	return `${JSON.stringify(sortKeys(value), null, 2)}\n`;
}

function jsonSchemaDocument({ id, title, definitions, io = "output" }) {
	return {
		$schema: "https://json-schema.org/draft/2020-12/schema",
		$id: id,
		title,
		$defs: Object.fromEntries(
			Object.entries(definitions).map(([name, schema]) => [
				name,
				rebaseDefinitionRefs(
					withoutSchemaDialect(
						z.toJSONSchema(schema, {
							io,
							target: "draft-2020-12",
							unrepresentable: "throw",
						}),
					),
					name,
				),
			]),
		),
	};
}

function protocolErrorResponse(description) {
	return {
		description,
		content: { "application/json": { schema: ProtocolErrorV1Schema } },
	};
}

const runtimeErrorResponses = {
	400: protocolErrorResponse("Invalid RuntimeHost request"),
	401: protocolErrorResponse("RuntimeHost authentication required"),
	403: protocolErrorResponse("Execution Grant is not authorized"),
	404: protocolErrorResponse("Runtime session or operation is unavailable"),
	409: protocolErrorResponse("Generation, fence, or operation conflict"),
	500: protocolErrorResponse("RuntimeHost operation failed"),
	503: protocolErrorResponse("Runtime or Driver is unavailable"),
};

const nativeCommandRefusalParameters = [
	{
		in: "header",
		name: runtimeNativeCommandRefusalHeader.name,
		required: false,
		schema: { type: "string", enum: [runtimeNativeCommandRefusalHeader.value] },
		description:
			"Requests HTTP 409 RUNTIME_NATIVE_COMMAND_NOT_SUBMITTED for a confirmed pre-send refusal. Without this capability, a confirmed refusal or a lookup of an unconfirmed V6 command returns retryable HTTP 503 RUNTIME_ACCEPTANCE_UNKNOWN.",
	},
];

function postOperation(operationId, requestSchema, responseSchema, mediaType) {
	const reportsNativeRefusal =
		operationId === "invokeNativeCapabilityV6" ||
		operationId === "recoverRuntimeStatusV3";
	return {
		...(reportsNativeRefusal
			? { parameters: nativeCommandRefusalParameters }
			: {}),
		operationId,
		requestBody: {
			required: true,
			content: { "application/json": { schema: requestSchema } },
		},
		responses: {
			200: {
				description: "RuntimeHost response",
				content: { [mediaType]: { schema: responseSchema } },
			},
			...runtimeErrorResponses,
			...(reportsNativeRefusal
				? {
						409: {
							...runtimeErrorResponses[409],
							headers: {
								[runtimeNativeCommandRefusalReasonHeader]: {
									required: false,
									schema: { type: "string", enum: ["authorization_expired"] },
								},
							},
						},
					}
				: {}),
		},
	};
}

function buildArtifacts() {
	const openapi = createDocument({
		openapi: "3.1.0",
		info: {
			title: "Agent Infra Common Contracts",
			version: "1.0.0",
		},
		paths: {},
		components: { schemas },
	});
	const jsonSchema = jsonSchemaDocument({
		id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/common.v1.schema.json",
		title: "Agent Infra Common Contracts V1",
		definitions: schemas,
	});
	const runtimeDefinitions = {
		...RuntimeHostV1SchemaDefinitions,
		...RuntimeEventV1SchemaDefinitions,
		...RuntimeDriverV1SchemaDefinitions,
	};
	const runtimeOpenApiDefinitions = {
		ProtocolErrorV1: ProtocolErrorV1Schema,
		...RuntimeHostV1SchemaDefinitions,
		...RuntimeEventV1SchemaDefinitions,
	};
	const runtimeJsonSchema = jsonSchemaDocument({
		id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/runtime.v1.schema.json",
		title: "Agent Infra Runtime Contracts V1",
		definitions: runtimeDefinitions,
	});
	const runtimeJsonSchemaV2 = jsonSchemaDocument({
		id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/runtime.v2.schema.json",
		title: "Agent Infra Runtime Contracts V2",
		definitions: {
			...RuntimeHostV2SchemaDefinitions,
			...RuntimeDriverV2SchemaDefinitions,
		},
	});
	const runtimeNativeMetadataJsonSchema = jsonSchemaDocument({
		id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/runtime-native-metadata.v1.schema.json",
		title: "Agent Infra Native Metadata Contracts V1",
		definitions: RuntimeNativeMetadataV1SchemaDefinitions,
	});
	const runtimeOriginalAdmissionCheckJsonSchema = jsonSchemaDocument({
		id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/runtime-original-admission-check.v1.schema.json",
		title: "Agent Infra Original Admission Check Contracts V1",
		definitions: RuntimeOriginalAdmissionCheckV1SchemaDefinitions,
	});
	const runtimeOpenapi = createDocument({
		openapi: "3.1.0",
		info: { title: "Agent Infra RuntimeHost Contract", version: "1.0.0" },
		security: [{ RuntimeServiceBearer: [] }],
		paths: {
			"/internal/runtime/v1/turns": {
				post: postOperation(
					"submitRuntimeTurnV1",
					RuntimeSubmitTurnRequestV1Schema,
					RuntimeOperationResponseV1Schema,
					"application/json",
				),
			},
			"/internal/runtime/v1/instructions": {
				post: postOperation(
					"supplementRuntimeTurnV1",
					RuntimeSupplementRequestV1Schema,
					RuntimeOperationResponseV1Schema,
					"application/json",
				),
			},
			"/internal/runtime/v1/stops": {
				post: postOperation(
					"stopRuntimeTurnV1",
					RuntimeStopRequestV1Schema,
					RuntimeOperationResponseV1Schema,
					"application/json",
				),
			},
			"/internal/runtime/v1/status": {
				post: postOperation(
					"readRuntimeStatusV1",
					RuntimeStatusRequestV1Schema,
					RuntimeStatusResponseV1Schema,
					"application/json",
				),
			},
			"/internal/runtime/v1/capabilities": {
				post: postOperation(
					"readRuntimeCapabilitiesV1",
					RuntimeCapabilitiesRequestV1Schema,
					RuntimeCapabilitiesResponseV1Schema,
					"application/json",
				),
			},
			"/internal/runtime/v1/skills": {
				post: postOperation(
					"readRuntimeSkillDirectoryV1",
					RuntimeSkillDirectoryRequestV1Schema,
					RuntimeSkillDirectoryResponseV1Schema,
					"application/json",
				),
			},
			"/internal/runtime/v1/skills/resources": {
				post: postOperation(
					"readRuntimeSkillResourceV1",
					RuntimeSkillResourceReadRequestV1Schema,
					RuntimeSkillResourceReadResponseV1Schema,
					"application/json",
				),
			},
			"/internal/runtime/v1/events/replay": {
				post: postOperation(
					"replayRuntimeEventsV1",
					RuntimeReplayRequestV1Schema,
					RuntimeEventV1Schema,
					"text/event-stream",
				),
			},
			"/internal/runtime/v1/events/stream": {
				post: postOperation(
					"streamRuntimeEventsV1",
					RuntimeReplayRequestV1Schema,
					RuntimeEventV1Schema,
					"text/event-stream",
				),
			},
			"/internal/runtime/v1/generations/cancel": {
				post: postOperation(
					"cancelRuntimeGenerationV1",
					RuntimeGenerationCancelRequestV1Schema,
					RuntimeOperationResponseV1Schema,
					"application/json",
				),
			},
		},
		components: {
			securitySchemes: {
				RuntimeServiceBearer: { type: "http", scheme: "bearer" },
			},
			schemas: runtimeOpenApiDefinitions,
		},
	});
	const runtimeOpenapiV2 = createDocument({
		openapi: "3.1.0",
		info: { title: "Agent Infra RuntimeHost Contract", version: "2.0.0" },
		security: [{ RuntimeServiceBearer: [] }],
		paths: {
			"/internal/runtime/v2/turns": {
				post: postOperation(
					"submitRuntimeTurnV2",
					RuntimeSubmitTurnRequestV2Schema,
					RuntimeOperationResponseV2Schema,
					"application/json",
				),
			},
			"/internal/runtime/v2/status": {
				post: postOperation(
					"recoverRuntimeStatusV2",
					RuntimeStatusRequestV2Schema,
					RuntimeStatusResponseV2Schema,
					"application/json",
				),
			},
		},
		components: {
			securitySchemes: {
				RuntimeServiceBearer: { type: "http", scheme: "bearer" },
			},
			schemas: {
				ProtocolErrorV1: ProtocolErrorV1Schema,
				...RuntimeHostV2SchemaDefinitions,
			},
		},
	});

	const runtimeDefinitionsV3 = {
		...RuntimeGrantV2SchemaDefinitions,
		...RuntimeHostV3SchemaDefinitions,
		...RuntimeEventV2SchemaDefinitions,
		...RuntimeLegacyMigrationV1SchemaDefinitions,
	};
	const runtimeJsonSchemaV3 = jsonSchemaDocument({
		id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/runtime.v3.schema.json",
		title: "Agent Infra Runtime Contracts V3",
		definitions: runtimeDefinitionsV3,
	});
	const runtimeJsonSchemaV4 = jsonSchemaDocument({
		id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/runtime.v4.schema.json",
		title: "Agent Infra Runtime Contracts V4",
		definitions: {
			...RuntimeGrantV2SchemaDefinitions,
			...RuntimeHostV4SchemaDefinitions,
			RuntimeEventReadRequestV4: RuntimeEventReadRequestV4Schema,
			RuntimeEventAckRequestV4: RuntimeEventAckRequestV4Schema,
			RuntimeEventReplayResponseV4: RuntimeEventReplayResponseV4Schema,
			RuntimeEventAckResponseV4: RuntimeEventAckResponseV4Schema,
		},
	});
	const v3Operations = [
		[
			"turns",
			"submitRuntimeTurnV3",
			"RuntimeSubmitTurnRequestV3",
			"RuntimeOperationResponseV3",
		],
		[
			"native-capability",
			"invokeNativeCapabilityV3",
			"RuntimeNativeCapabilityRequestV3",
			"RuntimeOperationResponseV3",
		],
		[
			"instructions",
			"supplementRuntimeTurnV3",
			"RuntimeSupplementRequestV3",
			"RuntimeOperationResponseV3",
		],
		[
			"stops",
			"stopRuntimeTurnV3",
			"RuntimeStopRequestV3",
			"RuntimeOperationResponseV3",
		],
		[
			"status",
			"recoverRuntimeStatusV3",
			"RuntimeStatusRequestV3",
			"RuntimeStatusResponseV3",
		],
		[
			"original-binding",
			"readOriginalRuntimeBindingV3",
			"RuntimeStatusRequestV3",
			"RuntimeOriginalBindingResponseV3",
		],
		[
			"generations/cancel",
			"cancelRuntimeGenerationV3",
			"RuntimeGenerationCancelRequestV3",
			"RuntimeOperationResponseV3",
		],
		[
			"authorizations/renew",
			"renewRuntimeAuthorizationV3",
			"RuntimeAuthorizationRenewRequestV3",
			"RuntimeAuthorizationRenewResponseV3",
		],
		[
			"events/ack",
			"acknowledgeRuntimeEventsV3",
			"RuntimeEventAckRequestV3",
			"RuntimeEventAckResponseV3",
		],
		[
			"browser/handoff",
			"executeBrowserHandoffV3",
			"RuntimeBrowserHandoffRequestV3",
			"RuntimeBrowserHandoffResponseV3",
		],
		[
			"browser/side-effect",
			"executeBrowserSideEffectV3",
			"RuntimeBrowserSideEffectConfirmationRequestV3",
			"RuntimeBrowserSideEffectConfirmationResponseV3",
		],
	];
	const runtimeOpenapiV3 = createDocument({
		openapi: "3.1.0",
		info: { title: "Agent Infra RuntimeHost Contract", version: "3.0.0" },
		security: [{ RuntimeServiceBearer: [] }],
		paths: {
			...Object.fromEntries(
				v3Operations.map(([path, operationId, request, response]) => [
					`/internal/runtime/v3/${path}`,
					{
						post: postOperation(
							operationId,
							runtimeDefinitionsV3[request],
							runtimeDefinitionsV3[response],
							"application/json",
						),
					},
				]),
			),
			"/internal/runtime/v3/events/stream": {
				post: postOperation(
					"streamRuntimeEventsV3",
					RuntimeHostV3SchemaDefinitions.RuntimeEventPersistRequestV3,
					RuntimeEventSchema,
					"text/event-stream",
				),
			},
		},
		components: {
			securitySchemes: {
				RuntimeServiceBearer: { type: "http", scheme: "bearer" },
			},
			schemas: {
				ProtocolErrorV1: ProtocolErrorV1Schema,
				...runtimeDefinitionsV3,
			},
		},
	});
	const runtimeOpenapiV4 = createDocument({
		openapi: "3.1.0",
		info: { title: "Agent Infra RuntimeHost Contract", version: "4.0.0" },
		security: [{ RuntimeServiceBearer: [] }],
		paths: {
			"/internal/runtime/v1/session-instance/read": {
				post: postOperation(
					"readSessionInstanceV1",
					SessionInstanceReadRequestV1Schema,
					SessionInstanceEvidenceV1Schema,
					"application/json",
				),
			},
			[sessionVolumeUsagePath]: {
				get: {
					operationId: "readSessionVolumeUsageV1",
					requestParams: {
						header: z.object({ [sessionVolumePodUidHeader]: z.string() }),
					},
					responses: {
						200: {
							description:
								"Used blocks in bytes and used inodes for the bound Session PVC",
							content: {
								"application/json": { schema: SessionVolumeUsageV1Schema },
							},
						},
						401: runtimeErrorResponses[401],
						404: {
							description: "Volume sampling is unavailable on this Runtime",
						},
						409: { description: "The Pod UID does not match this Runtime" },
						503: { description: "The filesystem sample is unavailable" },
					},
				},
			},
			"/internal/runtime/v2/executor-startup/read": {
				post: postOperation(
					"readExecutorStartupAdoptionV2",
					ExecutorInstanceAdoptionReadV2Schema,
					ExecutorInstanceAdoptionV2Schema,
					"application/json",
				),
			},
			"/internal/runtime/v4/turns": {
				post: postOperation(
					"submitRuntimeTurnV4",
					RuntimeHostV4SchemaDefinitions.RuntimeSubmitTurnTransportV4,
					RuntimeOperationResponseV4Schema,
					"application/json",
				),
			},
			"/internal/runtime/v4/instructions": {
				post: postOperation(
					"supplementRuntimeTurnV4",
					RuntimeHostV4SchemaDefinitions.RuntimeSupplementTransportV4,
					RuntimeOperationResponseV4Schema,
					"application/json",
				),
			},
			[runtimeSkillEvidenceNegotiationPath]: {
				get: {
					operationId: "readRuntimeSkillEvidenceVersion",
					responses: {
						200: {
							description: "Supported Skill evidence transport version",
							content: {
								"application/json": {
									schema: RuntimeSkillEvidenceNegotiationV1Schema,
								},
							},
						},
						...runtimeErrorResponses,
					},
				},
			},
			"/internal/runtime/v4/events/read": {
				post: postOperation(
					"readRuntimeEventsV4",
					RuntimeEventReadRequestV4Schema,
					RuntimeEventReplayResponseV4Schema,
					"application/json",
				),
			},
			"/internal/runtime/v4/events/ack": {
				post: postOperation(
					"acknowledgeRuntimeEventsV4",
					RuntimeEventAckRequestV4Schema,
					RuntimeEventAckResponseV4Schema,
					"application/json",
				),
			},
			"/internal/runtime/v4/execution-key/restore": {
				post: postOperation(
					"restoreRuntimeExecutionKeyV4",
					RuntimeRestoreExecutionKeyTransportV4Schema,
					RuntimeRestoreExecutionKeyResponseV4Schema,
					"application/json",
				),
			},
		},
		components: {
			securitySchemes: {
				RuntimeServiceBearer: { type: "http", scheme: "bearer" },
			},
			schemas: {
				ProtocolErrorV1: ProtocolErrorV1Schema,
				...RuntimeHostV4SchemaDefinitions,
				RuntimeEventReadRequestV4: RuntimeEventReadRequestV4Schema,
				RuntimeEventAckRequestV4: RuntimeEventAckRequestV4Schema,
				RuntimeEventReplayResponseV4: RuntimeEventReplayResponseV4Schema,
				RuntimeEventAckResponseV4: RuntimeEventAckResponseV4Schema,
			},
		},
	});

	const runtimeJsonSchemaV5 = jsonSchemaDocument({
		id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/runtime.v5.schema.json",
		title: "Agent Infra Runtime Contracts V5",
		definitions: {
			...RuntimeGrantV2SchemaDefinitions,
			...RuntimeHostV5SchemaDefinitions,
		},
	});
	const runtimeOpenapiV5 = createDocument({
		openapi: "3.1.0",
		info: { title: "Agent Infra RuntimeHost Contract", version: "5.0.0" },
		security: [{ RuntimeServiceBearer: [] }],
		paths: {
			"/internal/runtime/v5/native-capability": {
				post: postOperation(
					"invokeNativeCapabilityV5",
					RuntimeHostV5SchemaDefinitions.RuntimeNativeCapabilityTransportV5,
					RuntimeOperationResponseV5Schema,
					"application/json",
				),
			},
			"/internal/runtime/v5/execution-key/restore": {
				post: postOperation(
					"restoreRuntimeExecutionKeyV5",
					RuntimeRestoreExecutionKeyTransportV5Schema,
					RuntimeRestoreExecutionKeyResponseV5Schema,
					"application/json",
				),
			},
		},
		components: {
			securitySchemes: {
				RuntimeServiceBearer: { type: "http", scheme: "bearer" },
			},
			schemas: {
				ProtocolErrorV1: ProtocolErrorV1Schema,
				...RuntimeHostV5SchemaDefinitions,
			},
		},
	});

	const runtimeJsonSchemaV6 = jsonSchemaDocument({
		id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/runtime.v6.schema.json",
		title: "Agent Infra Runtime Contracts V6",
		definitions: { ...RuntimeHostV6SchemaDefinitions },
	});
	const runtimeOpenapiV6 = createDocument({
		openapi: "3.1.0",
		info: { title: "Agent Infra RuntimeHost Contract", version: "6.0.0" },
		security: [{ RuntimeServiceBearer: [] }],
		paths: {
			[workspaceCheckpointHostControlPathV1]: {
				post: {
					...postOperation(
						"controlWorkspaceCheckpoint",
						WorkspaceCheckpointHostRequestV1Schema,
						WorkspaceCheckpointHostResponseV1Schema,
						"application/json",
					),
					description: `The decoded HTTP success response body is UTF-8 JSON and is at most ${workspaceCheckpointHostResponseLimitBytesV1} bytes before JSON parsing.`,
				},
			},
			"/internal/runtime/v6/native-capability": {
				post: postOperation(
					"invokeNativeCapabilityV6",
					RuntimeHostV6SchemaDefinitions.RuntimeNativeCapabilityTransportV6,
					RuntimeHostV6SchemaDefinitions.RuntimeOperationResponseV6,
					"application/json",
				),
			},
		},
		components: {
			securitySchemes: {
				RuntimeServiceBearer: { type: "http", scheme: "bearer" },
			},
			schemas: {
				ProtocolErrorV1: ProtocolErrorV1Schema,
				...RuntimeHostV6SchemaDefinitions,
			},
		},
	});

	// #5810 p3 initial-installation preflight entry only (engineering Spec §10.4.1).
	const p3 = P3PreflightV1SchemaDefinitions;
	const runtimeP3PreflightOpenapiV1 = createDocument({
		openapi: "3.1.0",
		info: {
			title: "Agent Infra RuntimeHost p3 Preflight Contract",
			version: "1.0.0",
		},
		security: [{ RuntimeServiceBearer: [] }],
		paths: {
			"/internal/runtime/p3-preflight/v1/nonce": {
				post: postOperation(
					"readP3PreflightNonceV1",
					z.strictObject({}),
					p3.P3PreflightNonceResponseV1,
					"application/json",
				),
			},
			"/internal/runtime/p3-preflight/v1/turns": {
				post: postOperation(
					"submitP3PreflightTurnV1",
					p3.P3PreflightHandoffV1,
					RuntimeOperationResponseV4Schema,
					"application/json",
				),
			},
			"/internal/runtime/p3-preflight/v1/checks/next": {
				post: postOperation(
					"pullP3PreflightCheckV1",
					p3.P3PreflightCheckPullRequestV1,
					p3.P3PreflightCheckPullResponseV1,
					"application/json",
				),
			},
			"/internal/runtime/p3-preflight/v1/checks/result": {
				post: postOperation(
					"returnP3PreflightCheckResultV1",
					p3.P3PreflightCheckResultV1,
					p3.P3PreflightCheckAcceptedV1,
					"application/json",
				),
			},
			"/internal/runtime/p3-preflight/v1/records": {
				post: postOperation(
					"readP3PreflightRecordsV1",
					p3.P3PreflightCheckPullRequestV1,
					z.strictObject({ v: z.literal(1), records: z.array(z.unknown()) }),
					"application/json",
				),
			},
		},
		components: {
			securitySchemes: {
				RuntimeServiceBearer: { type: "http", scheme: "bearer" },
			},
			schemas: {
				ProtocolErrorV1: ProtocolErrorV1Schema,
				...P3PreflightV1SchemaDefinitions,
			},
		},
	});

	const pilotBrowserOpenapi = createDocument({
		openapi: "3.1.0",
		info: {
			title: "Agent Infra Pilot Browser API",
			version: "1.0.0",
		},
		paths: {
			...pilotBrowserOpenApiPathsV1,
			...fileOpenApiPathsV1,
			...pilotBrowserSseOpenApiPathsV1,
			...pilotScopedAuditOpenApiPathsV1,
			...pilotScopedAuditOpenApiPathsV2,
			...pilotTaskOpenApiPathsV1,
			...wecomBotConnectionOpenApiPathsV2,
			...observabilityOpenApiPathsV1,
		},
		components: {
			securitySchemes: {
				platformApiCredential: { type: "http", scheme: "bearer" },
				PlatformSession: {
					type: "apiKey",
					in: "cookie",
					name: "__Host-platform-session",
				},
			},
			schemas: {
				...pilotBrowserSchemasV1,
				...pilotSseSchemasV1,
				...fileSchemasV1,
				...pilotScopedAuditSchemasV1,
				...pilotScopedAuditSchemasV2,
				...pilotTaskSchemasV1,
				...wecomBotConnectionSchemasV2,
				...observabilitySchemasV1,
			},
		},
	});
	const pilotBrowserOpenapiV2 = createDocument({
		openapi: "3.1.0",
		info: {
			title: "Agent Infra Pilot Browser Audit API",
			version: "2.0.0",
		},
		paths: {
			...pilotBrowserOpenApiPathsV2,
			...pilotBrowserOpenApiPathsV3,
			...operationsResourceOpenApiPathsV2,
			...operationsTaskOpenApiPathsV2,
			...agentDetailOpenApiPathsV1,
			...directorySearchOpenApiPathsV1,
			...agentCreationFailureOpenApiPathsV1,
			...pilotOperationOpenApiPathsV2,
			...skillHubReadOpenApiPathsV1,
			...skillHubReviewOpenApiPathsV1,
			...skillHubVersionDetailOpenApiPathsV1,
			...skillHubProjectOpenApiPathsV1,
			...skillHubProjectContentOpenApiPathsV1,
			...skillHubInstallationOpenApiPathsV1,
			...skillHubImportOpenApiPathsV1,
			...skillHubPublicationOpenApiPathsV1,
			...skillHubAgentBindingOpenApiPathsV1,
			...nativeMetadataOpenApiPathsV1,
			...runtimeEvidenceOpenApiPathsV1,
			...nativeCapabilityInvocationOpenApiPathsV1,
			...connectionInstallationOpenApiPathsV1,
		},
		components: {
			securitySchemes: {
				platformApiCredential: { type: "http", scheme: "bearer" },
				PlatformSession: {
					type: "apiKey",
					in: "cookie",
					name: "__Host-platform-session",
				},
			},
			schemas: {
				...pilotBrowserSchemasV2,
				...operationsResourceSchemasV2,
				...agentDetailSchemasV1,
				...directorySearchSchemasV1,
				...agentCreationFailureSchemasV1,
				...pilotOperationSchemasV2,
				...skillHubReadSchemasV1,
				...skillHubReviewSchemasV1,
				...skillHubVersionDetailSchemasV1,
				...skillHubProjectSchemasV1,
				...skillHubProjectContentSchemasV1,
				...skillHubInstallationSchemasV1,
				...skillHubImportSchemasV1,
				...skillHubPublicationSchemasV1,
				...skillHubAgentBindingSchemasV1,
				...nativeMetadataSchemasV1,
				...runtimeEvidenceSchemasV1,
				...nativeCapabilityInvocationSchemasV1,
			},
		},
	});
	const pilotSseJsonSchema = jsonSchemaDocument({
		id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/pilot-sse.v1.schema.json",
		title: "Agent Infra Pilot SSE Contracts V1",
		definitions: pilotSseSchemasV1,
	});
	const pilotDelegatedJsonSchema = jsonSchemaDocument({
		id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/pilot-delegated.v1.schema.json",
		title: "Agent Infra Pilot Delegated Contracts V1",
		definitions: pilotDelegatedSchemasV1,
	});
	const pilotDelegatedOpenapi = createDocument({
		openapi: "3.1.0",
		info: {
			title: "Agent Infra Pilot Delegated Action API",
			version: "1.0.0",
		},
		paths: pilotDelegatedOpenApiPathsV1,
		components: { schemas: pilotDelegatedSchemasV1 },
	});
	const pilotDirectJsonSchema = jsonSchemaDocument({
		id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/pilot-direct.v1.schema.json",
		title: "Agent Infra Pilot Direct MCP Contracts V1",
		definitions: pilotDirectSchemasV1,
	});
	const pilotDirectOpenapi = createDocument({
		openapi: "3.1.0",
		info: {
			title: "Agent Infra Pilot Direct MCP/API",
			version: "1.0.0",
		},
		security: [{ PrincipalBearer: [] }],
		paths: pilotDirectOpenApiPathsV1,
		components: {
			securitySchemes: {
				PrincipalBearer: { type: "http", scheme: "bearer" },
			},
			schemas: pilotDirectSchemasV1,
		},
	});
	const registryManifestJsonSchema = jsonSchemaDocument({
		id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/registry-manifest.v1.schema.json",
		title: "Agent Infra Registry and Runtime Manifest Contracts V1",
		definitions: registryManifestSchemasV1,
		io: "input",
	});
	const kubernetesWorkloadJsonSchema = jsonSchemaDocument({
		id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/kubernetes-workload.v1.schema.json",
		title: "Agent Infra Kubernetes Workload Contracts V1",
		definitions: kubernetesWorkloadSchemasV1,
		io: "input",
	});
	const secretLifecycleJsonSchema = jsonSchemaDocument({
		id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/secret-lifecycle.v1.schema.json",
		title: "Agent Infra Secret Lifecycle Contracts V1",
		definitions: secretLifecycleSchemasV1,
		io: "input",
	});
	const workerResultJsonSchema = jsonSchemaDocument({
		id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/worker-result.v1.schema.json",
		title: "Agent Infra Worker Result Contracts V1",
		definitions: workerResultSchemasV1,
		io: "input",
	});
	return {
		browserCapabilityJsonSchema: jsonSchemaDocument({
			id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/browser-capability.v1.schema.json",
			title: "Agent Infra Browser Capability Contracts V1",
			definitions: {
				BrowserCapabilityAvailableV1: BrowserCapabilityAvailableV1Schema,
				BrowserCapabilityConformanceReceiptV1:
					BrowserCapabilityConformanceReceiptV1Schema,
				BrowserCapabilityDeclarationV1: BrowserCapabilityDeclarationV1Schema,
				BrowserCapabilityDiscoveryRequestV1:
					BrowserCapabilityDiscoveryRequestV1Schema,
				BrowserCapabilityErrorV1: BrowserCapabilityErrorV1Schema,
				BrowserCapabilityProjectionV1: BrowserCapabilityProjectionV1Schema,
				BrowserCapabilityProvenanceV1: BrowserCapabilityProvenanceV1Schema,
				BrowserCapabilityUnavailableV1: BrowserCapabilityUnavailableV1Schema,
			},
		}),
		previewCandidateDecisionOpenapi: createDocument({
			openapi: "3.1.0",
			info: {
				title: "Agent Infra Preview Candidate Decision",
				version: "1.0.0",
			},
			security: [{ PreviewCandidateApiBearer: [] }],
			paths: previewCandidateDecisionOpenApiPathsV1,
			components: {
				securitySchemes: {
					PreviewCandidateApiBearer: { type: "http", scheme: "bearer" },
				},
			},
		}),
		browserCapabilityOpenapi: createDocument({
			openapi: "3.1.0",
			info: { title: "Agent Infra Browser Capability", version: "1.0.0" },
			security: [{ RuntimeServiceBearer: [] }],
			paths: browserCapabilityOpenApiPathsV1,
			components: {
				securitySchemes: {
					RuntimeServiceBearer: { type: "http", scheme: "bearer" },
				},
				schemas: {
					BrowserCapabilityAvailableV1: BrowserCapabilityAvailableV1Schema,
					BrowserCapabilityConformanceReceiptV1:
						BrowserCapabilityConformanceReceiptV1Schema,
					BrowserCapabilityDeclarationV1: BrowserCapabilityDeclarationV1Schema,
					BrowserCapabilityDiscoveryRequestV1:
						BrowserCapabilityDiscoveryRequestV1Schema,
					BrowserCapabilityErrorV1: BrowserCapabilityErrorV1Schema,
					BrowserCapabilityProjectionV1: BrowserCapabilityProjectionV1Schema,
					BrowserCapabilityProvenanceV1: BrowserCapabilityProvenanceV1Schema,
					BrowserCapabilityUnavailableV1: BrowserCapabilityUnavailableV1Schema,
				},
			},
		}),
		enterpriseDirectoryOpenapi: createDocument({
			openapi: "3.1.0",
			info: { title: "Enterprise Directory Snapshot API", version: "1.0.0" },
			security: [{ DirectoryServiceBearer: [] }],
			paths: enterpriseDirectoryOpenApiPathsV1,
			components: {
				securitySchemes: {
					DirectoryServiceBearer: { type: "http", scheme: "bearer" },
				},
				schemas: {
					EnterpriseDirectorySnapshotV1: EnterpriseDirectorySnapshotV1Schema,
				},
			},
		}),
		enterpriseDirectoryOpenapiV2: createDocument({
			openapi: "3.1.0",
			info: { title: "Enterprise Directory Snapshot API", version: "2.0.0" },
			security: [{ DirectoryServiceBearer: [] }],
			paths: enterpriseDirectoryOpenApiPathsV2,
			components: {
				securitySchemes: {
					DirectoryServiceBearer: { type: "http", scheme: "bearer" },
				},
				schemas: {
					EnterpriseDirectorySnapshotV2: EnterpriseDirectorySnapshotV2Schema,
				},
			},
		}),
		enterpriseDirectoryOpenapiV3: createDocument({
			openapi: "3.1.0",
			info: { title: "Enterprise Directory Snapshot API", version: "3.0.0" },
			security: [{ DirectoryServiceBearer: [] }],
			paths: enterpriseDirectoryOpenApiPathsV3,
			components: {
				securitySchemes: {
					DirectoryServiceBearer: { type: "http", scheme: "bearer" },
				},
				schemas: {
					EnterpriseDirectorySnapshotV3: EnterpriseDirectorySnapshotV3Schema,
				},
			},
		}),
		readinessJsonSchema: jsonSchemaDocument({
			id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/runtime-readiness.v1.schema.json",
			title: "Agent Infra Workload Readiness V1",
			definitions: WorkloadReadinessV1SchemaDefinitions,
		}),
		readinessOpenapi: createDocument({
			openapi: "3.1.0",
			info: {
				title: "Agent Infra Workload Readiness Contract",
				version: "1.0.0",
			},
			security: [{ RuntimeServiceBearer: [] }],
			paths: {
				"/internal/runtime/v1/readiness": {
					post: postOperation(
						"readWorkloadReadinessV1",
						WorkloadReadinessRequestV1Schema,
						WorkloadReadinessResponseV1Schema,
						"application/json",
					),
				},
			},
			components: {
				securitySchemes: {
					RuntimeServiceBearer: { type: "http", scheme: "bearer" },
				},
				schemas: WorkloadReadinessV1SchemaDefinitions,
			},
		}),
		readinessV2JsonSchema: jsonSchemaDocument({
			id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/runtime-readiness.v2.schema.json",
			title: "Agent Infra Workload Readiness V2",
			definitions: WorkloadReadinessV2SchemaDefinitions,
		}),
		readinessV2Openapi: createDocument({
			openapi: "3.1.0",
			info: {
				title: "Agent Infra Workload Readiness Contract",
				version: "2.0.0",
			},
			security: [{ RuntimeServiceBearer: [] }],
			paths: {
				[workloadReadinessV2Path]: {
					post: postOperation(
						"readWorkloadReadinessV2",
						WorkloadReadinessRequestV2Schema,
						WorkloadReadinessResponseV2Schema,
						"application/json",
					),
				},
			},
			components: {
				securitySchemes: {
					RuntimeServiceBearer: { type: "http", scheme: "bearer" },
				},
				schemas: WorkloadReadinessV2SchemaDefinitions,
			},
		}),
		fileJsonSchema: jsonSchemaDocument({
			id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/files.v1.schema.json",
			title: "Platform File Contracts V1",
			definitions: fileSchemasV1,
		}),
		fileOpenapi: createDocument({
			openapi: "3.1.0",
			info: { title: "Platform Authenticated Files API", version: "1.0.0" },
			paths: {
				...fileOpenApiPathsV1,
				...fileExchangeOpenApiPathsV1,
				...runtimeFileExchangeOpenApiPathsV1,
				...workspaceCheckpointFilePathsV1,
			},
			components: {
				schemas: fileSchemasV1,
				securitySchemes: workspaceCheckpointFileSecurityV1,
			},
		}),
		platformAuthOpenapi: createDocument({
			openapi: "3.1.0",
			info: { title: "Platform Browser Authentication API", version: "1.0.0" },
			paths: platformAuthOpenApiPathsV1,
			components: {
				securitySchemes: {
					PlatformSession: {
						type: "apiKey",
						in: "cookie",
						name: "__Host-platform-session",
					},
				},
			},
		}),
		platformAuthOpenapiV2: createDocument({
			openapi: "3.1.0",
			info: { title: "Platform Browser Authentication API", version: "2.0.0" },
			paths: platformAuthOpenApiPathsV2,
			components: {
				securitySchemes: {
					PlatformSession: {
						type: "apiKey",
						in: "cookie",
						name: "__Host-platform-session",
					},
				},
			},
		}),
		jsonSchema,
		openapi,
		pilotBrowserOpenapi,
		connectionRegistrationOwnerOpenapi: createDocument({
			openapi: "3.1.0",
			info: {
				title: "Connection registration current Owner",
				version: "1.0.0",
			},
			paths: connectionRegistrationOwnerOpenApiPathsV1,
			components: {
				securitySchemes: {
					ConnectionOwnerReader: { type: "http", scheme: "bearer" },
				},
			},
		}),
		connectionInstallationAdministrationOpenapi: createDocument({
			openapi: "3.1.0",
			info: {
				title: "Platform Connection installation administration",
				version: "1.0.0",
			},
			paths: connectionInstallationAdministrationOpenApiPathsV1,
			components: {
				securitySchemes: {
					PlatformSession: {
						type: "apiKey",
						in: "cookie",
						name: "__Host-platform-session",
					},
				},
			},
		}),
		standardTemplateReleaseOpenapi: createDocument({
			openapi: "3.1.0",
			info: { title: "Standard template deployment release", version: "1.0.0" },
			paths: standardTemplateReleaseOpenApiPathsV1,
		}),
		sessionComputeRecoveryOpenapiV1: createDocument({
			openapi: "3.1.0",
			info: {
				title: "Production Session compute recovery inventory",
				version: "1.0.0",
			},
			paths: sessionComputeRecoveryOpenApiPathsV1,
			components: {
				securitySchemes: {
					productionDeploymentOidc: {
						type: "http",
						scheme: "bearer",
						bearerFormat: "JWT",
					},
				},
			},
		}),
		templatePublicationOpenapiV1: createDocument({
			openapi: "3.1.0",
			info: {
				title: "Deployment-owned automatic template publication",
				version: "1.0.0",
			},
			paths: templatePublicationOpenApiPathsV1,
		}),
		standardTemplateReleaseOpenapiV2: createDocument({
			openapi: "3.1.0",
			info: { title: "Standard template deployment upgrade", version: "2.0.0" },
			paths: standardTemplateReleaseOpenApiPathsV2,
		}),
		pilotBrowserOpenapiV2,
		pilotDelegatedJsonSchema,
		pilotDelegatedOpenapi,
		pilotDirectJsonSchema,
		pilotDirectOpenapi,
		pilotSseJsonSchema,
		pilotSseJsonSchemaV2: jsonSchemaDocument({
			id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/pilot-sse.v2.schema.json",
			title: "Agent Infra Pilot SSE Contracts V2",
			definitions: pilotOperationSseSchemasV2,
		}),
		kubernetesWorkloadJsonSchema,
		registryManifestJsonSchema,
		secretLifecycleJsonSchema,
		workerResultJsonSchema,
		runtimeOAuthJsonSchema: jsonSchemaDocument({
			id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/runtime-oauth.v1.schema.json",
			title: "Runtime OAuth installation contracts V1",
			definitions: {
				...RuntimeOAuthV1SchemaDefinitions,
				...ConnectionInstallationV1SchemaDefinitions,
			},
		}),
		runtimeOAuthOpenapi: createDocument({
			openapi: "3.1.0",
			info: { title: "Runtime protected OAuth receiver", version: "1.0.0" },
			security: [{ RuntimeServiceBearer: [] }],
			paths: Object.fromEntries(
				["begin", "callback", "confirm", "status", "refresh"].map((command) => [
					`/internal/runtime/oauth/v1/${command}`,
					{
						post: postOperation(
							`runtimeOAuth${command[0].toUpperCase()}${command.slice(1)}V1`,
							RuntimeOAuthV1SchemaDefinitions[
								`RuntimeOAuth${command[0].toUpperCase()}${command.slice(1)}RequestV1`
							],
							RuntimeOAuthV1SchemaDefinitions.RuntimeOAuthResponseV1,
							"application/json",
						),
					},
				]),
			),
			components: {
				securitySchemes: {
					RuntimeServiceBearer: { type: "http", scheme: "bearer" },
				},
				schemas: { ProtocolErrorV1: ProtocolErrorV1Schema },
			},
		}),
		runtimeJsonSchemaV3,
		runtimeJsonSchemaV4,
		runtimeJsonSchemaV5,
		runtimeJsonSchemaV6,
		runtimeOpenapiV3,
		runtimeOpenapiV4,
		runtimeOpenapiV5,
		runtimeOpenapiV6,
		runtimeJsonSchema,
		runtimeNativeMetadataJsonSchema,
		runtimeOriginalAdmissionCheckJsonSchema,
		runtimeJsonSchemaV2,
		runtimeConfigurationJsonSchemaV3: jsonSchemaDocument({
			id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/runtime-configuration.v3.schema.json",
			title: "Agent Infra Runtime Configuration V3",
			definitions: {
				RuntimeModelConfigurationV3: RuntimeModelConfigurationV3Schema,
			},
		}),
		runtimeConfigurationJsonSchemaV4: jsonSchemaDocument({
			id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/runtime-configuration.v4.schema.json",
			title: "Agent Infra Runtime Configuration V4",
			definitions: {
				RuntimeModelConfigurationV4: RuntimeModelConfigurationV4Schema,
			},
		}),
		runtimeP3PreflightJsonSchemaV1: jsonSchemaDocument({
			id: "https://github.com/AgoraIO-Extensions/agent-infra/schemas/runtime-p3-preflight.v1.schema.json",
			title: "Agent Infra RuntimeHost p3 Preflight V1",
			definitions: P3PreflightV1SchemaDefinitions,
		}),
		runtimeP3PreflightOpenapiV1,
		runtimeOpenapi,
		runtimeOpenapiV2,
	};
}

async function writeArtifacts(artifacts) {
	for (const [kind, path] of Object.entries(artifactPaths)) {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, serialize(artifacts[kind]), "utf8");
	}
}

async function checkArtifacts(artifacts) {
	const drift = [];
	for (const [kind, path] of Object.entries(artifactPaths)) {
		const expected = serialize(artifacts[kind]);
		const actual = await readFile(path, "utf8").catch(() => undefined);
		if (actual !== expected) drift.push(path);
	}
	if (drift.length > 0) {
		throw new Error(
			`Generated contract artifacts are stale: ${drift.join(", ")}`,
		);
	}
}

const artifacts = buildArtifacts();

if (command === "--stdout") {
	process.stdout.write(serialize(artifacts));
} else if (command === "--write") {
	await writeArtifacts(artifacts);
} else if (command === "--check") {
	await checkArtifacts(artifacts);
} else {
	throw new Error(
		"Usage: generate.mjs (--stdout | --write | --check) [--root directory]",
	);
}
