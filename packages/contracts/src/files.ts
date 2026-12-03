import { z } from "zod";
import {
	IdempotencyKeyV1Schema,
	OpaqueIdV1Schema,
	Rfc3339TimestampV1Schema,
} from "./index.ts";
import { ExecutionGrantV1Schema } from "./pilot/delegated.ts";
import { RuntimeExecutionGrantV4Schema } from "./runtime/host-v4.ts";
import { SandboxWorkspaceReferenceV1Schema } from "./workspace-reference.ts";

export * from "./workspace-checkpoint-files.ts";
export * from "./workspace-reference.ts";

export const FileDescriptorV1Schema = z.strictObject({
	name: z
		.string()
		.min(1)
		.max(255)
		.regex(/^[^\p{Cc}/\\]+$/u),
	mediaType: z
		.string()
		.max(127)
		.regex(/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/),
	sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const EvaluationFileBindingV1Schema = z.strictObject({
	principal: z.strictObject({
		kind: z.enum(["user", "application"]),
		id: OpaqueIdV1Schema,
	}),
	authorizationRecordId: OpaqueIdV1Schema,
	deliveryFence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export const FileExecutionBindingV1Schema = z.strictObject({
	evaluation: EvaluationFileBindingV1Schema.optional(),
	executionId: OpaqueIdV1Schema,
	sessionGeneration: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
	grantId: OpaqueIdV1Schema,
});
export const FileAccessClaimsV1Schema = z
	.strictObject({
		schemaVersion: z.literal(1),
		purpose: z.literal("file_access"),
		issuer: z.string().min(1).max(255),
		audience: z.literal("platform_files"),
		accessId: OpaqueIdV1Schema,
		fileId: OpaqueIdV1Schema,
		actorId: OpaqueIdV1Schema,
		agentId: OpaqueIdV1Schema,
		channelId: OpaqueIdV1Schema,
		conversationId: OpaqueIdV1Schema,
		operation: z.enum(["read", "write"]),
		issuedAt: Rfc3339TimestampV1Schema,
		expiresAt: Rfc3339TimestampV1Schema,
		maxBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
		execution: FileExecutionBindingV1Schema.nullable(),
	})
	.superRefine((value, context) => {
		const binding = value.execution?.evaluation;
		if (
			binding &&
			(value.channelId !== "eval" || binding.principal.id !== value.actorId)
		)
			context.addIssue({
				code: "custom",
				message: "Invalid Eval execution binding",
			});
		if (value.channelId === "eval" && !binding)
			context.addIssue({
				code: "custom",
				message: "Eval execution binding is required",
			});
	});
export type FileDescriptorV1 = z.infer<typeof FileDescriptorV1Schema>;
export type FileAccessClaimsV1 = z.infer<typeof FileAccessClaimsV1Schema>;

export const FileLimitsV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	revision: z.string().min(1).max(255),
	expiresAt: Rfc3339TimestampV1Schema,
	mediaTypes: z.array(FileDescriptorV1Schema.shape.mediaType).min(1).max(128),
	maxBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export const FileLimitDeclarationScopeV1Schema = z.enum([
	"deployment",
	"agent",
	"channel",
]);
export const FileLimitDeclarationInputV1Schema = z.strictObject({
	expiresAt: Rfc3339TimestampV1Schema,
	mediaTypes: z.array(FileDescriptorV1Schema.shape.mediaType).min(1).max(128),
	maxBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export const FileLimitDeclarationWriteRequestV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	declaration: FileLimitDeclarationInputV1Schema,
	/** `null` creates the declaration; a number compares and swaps the stored revision. */
	expectedRevision: z
		.number()
		.int()
		.positive()
		.max(Number.MAX_SAFE_INTEGER)
		.nullable(),
});
export const FileLimitDeclarationProjectionV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	scope: FileLimitDeclarationScopeV1Schema,
	revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
	expiresAt: Rfc3339TimestampV1Schema,
	mediaTypes: z.array(FileDescriptorV1Schema.shape.mediaType).min(1).max(128),
	maxBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
	updatedAt: Rfc3339TimestampV1Schema,
	updatedBy: OpaqueIdV1Schema,
});
export const FileLimitDeclarationResponseV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	declaration: FileLimitDeclarationProjectionV1Schema,
});
export const FileIntentRequestV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	descriptor: FileDescriptorV1Schema,
});
export const FileProjectionV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	fileId: OpaqueIdV1Schema,
	kind: z.enum(["attachment", "result"]),
	descriptor: FileDescriptorV1Schema,
	status: z.enum([
		"pending",
		"available",
		"failed",
		"expired",
		"deleting",
		"deleted",
	]),
	createdAt: Rfc3339TimestampV1Schema,
	expiresAt: Rfc3339TimestampV1Schema,
});
export const FileAccessRequestV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	operation: z.enum(["read", "write"]),
});
export const FileAccessGrantV1Schema = ExecutionGrantV1Schema;
export const FileAccessResponseV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	accessId: OpaqueIdV1Schema,
	file: FileProjectionV1Schema,
	path: z
		.string()
		.regex(/^\/api\/v1\/conversations\/[^/?#]+\/files\/[^/?#]+\/content$/),
	grant: FileAccessGrantV1Schema,
	expiresAt: Rfc3339TimestampV1Schema,
});
export const FileCompleteRequestV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	accessId: OpaqueIdV1Schema,
});
export const FileExchangeRequestV1Schema = z.discriminatedUnion("operation", [
	z.strictObject({
		schemaVersion: z.literal(1),
		operation: z.literal("read"),
		executionGrant: FileAccessGrantV1Schema,
		accessIdempotencyKey: z
			.string()
			.regex(/^[A-Za-z0-9._~-]{1,128}$/)
			.optional(),
		fileId: OpaqueIdV1Schema,
	}),
	z.strictObject({
		schemaVersion: z.literal(1),
		operation: z.literal("result"),
		executionGrant: FileAccessGrantV1Schema,
		accessIdempotencyKey: z
			.string()
			.regex(/^[A-Za-z0-9._~-]{1,128}$/)
			.optional(),
		descriptor: FileDescriptorV1Schema,
	}),
]);

const runtimeFileExchangeBindingV1 = {
	schemaVersion: z.literal(1),
	actorId: OpaqueIdV1Schema,
	agentId: OpaqueIdV1Schema,
	channelId: OpaqueIdV1Schema,
	conversationId: OpaqueIdV1Schema,
	executionId: OpaqueIdV1Schema,
	sessionGeneration: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
	grantId: OpaqueIdV1Schema,
	expiresAt: Rfc3339TimestampV1Schema,
	idempotencyKey: IdempotencyKeyV1Schema,
};
export const RuntimeFileExchangeRequestV1Schema = z.discriminatedUnion(
	"operation",
	[
		z.strictObject({
			...runtimeFileExchangeBindingV1,
			operation: z.literal("read"),
			fileId: OpaqueIdV1Schema,
		}),
		z.strictObject({
			...runtimeFileExchangeBindingV1,
			operation: z.literal("result"),
			descriptor: FileDescriptorV1Schema,
		}),
	],
);
export type RuntimeFileExchangeRequestV1 = z.infer<
	typeof RuntimeFileExchangeRequestV1Schema
>;

// #2968: the positive exchange carries the original signed V4 Execution Grant
// and nothing the caller could self-report. Identity, conversation, execution,
// allowlist and expiry are derived from the verified claims and the persisted
// Execution, never from this request.
const runtimeFileExchangeGrantV2 = {
	schemaVersion: z.literal(2),
	executionGrant: RuntimeExecutionGrantV4Schema,
	idempotencyKey: IdempotencyKeyV1Schema,
};
export const RuntimeFileExchangeRequestV2Schema = z.discriminatedUnion(
	"operation",
	[
		z.strictObject({
			...runtimeFileExchangeGrantV2,
			operation: z.literal("read"),
			fileId: OpaqueIdV1Schema,
		}),
		z.strictObject({
			...runtimeFileExchangeGrantV2,
			operation: z.literal("result"),
			descriptor: FileDescriptorV1Schema,
			/**
			 * #3226：回答内 `sandbox:` 引用对应的规范化工作区相对路径；其他来源为 null 或省略。
			 * 平台在分配结果意图时写入文件记录，持久化 `result.file` 前与事件核对。
			 */
			workspaceReference:
				SandboxWorkspaceReferenceV1Schema.nullable().optional(),
		}),
	],
);
export type RuntimeFileExchangeRequestV2 = z.infer<
	typeof RuntimeFileExchangeRequestV2Schema
>;
// The same internal route accepts both wire versions; it dispatches on
// `schemaVersion` and keeps the self-reported V1 request rejected.
export const RuntimeFileExchangeRequestSchema = z.union([
	RuntimeFileExchangeRequestV1Schema,
	RuntimeFileExchangeRequestV2Schema,
]);
export type RuntimeFileExchangeRequest = z.infer<
	typeof RuntimeFileExchangeRequestSchema
>;
export const fileSchemasV1 = {
	FileDescriptorV1: FileDescriptorV1Schema,
	FileLimitsV1: FileLimitsV1Schema,
	FileLimitDeclarationInputV1: FileLimitDeclarationInputV1Schema,
	FileLimitDeclarationScopeV1: FileLimitDeclarationScopeV1Schema,
	FileLimitDeclarationWriteRequestV1: FileLimitDeclarationWriteRequestV1Schema,
	FileLimitDeclarationProjectionV1: FileLimitDeclarationProjectionV1Schema,
	FileLimitDeclarationResponseV1: FileLimitDeclarationResponseV1Schema,
	FileProjectionV1: FileProjectionV1Schema,
	FileIntentRequestV1: FileIntentRequestV1Schema,
	FileAccessRequestV1: FileAccessRequestV1Schema,
	FileAccessClaimsV1: FileAccessClaimsV1Schema,
	FileAccessGrantV1: FileAccessGrantV1Schema,
	FileAccessResponseV1: FileAccessResponseV1Schema,
	FileCompleteRequestV1: FileCompleteRequestV1Schema,
	FileExchangeRequestV1: FileExchangeRequestV1Schema,
	RuntimeFileExchangeRequestV1: RuntimeFileExchangeRequestV1Schema,
	RuntimeFileExchangeRequestV2: RuntimeFileExchangeRequestV2Schema,
	RuntimeFileExchangeRequest: RuntimeFileExchangeRequestSchema,
};
export type FileAccessGrantV1 = z.infer<typeof FileAccessGrantV1Schema>;

const jsonBody = (schema: z.ZodType) => ({
	required: true,
	content: { "application/json": { schema } },
});
const jsonResponse = (schema: z.ZodType) => ({
	description: "Success",
	content: { "application/json": { schema } },
});
const conversationParameter = {
	name: "conversationId",
	in: "path" as const,
	required: true,
	schema: OpaqueIdV1Schema,
};
const fileParameter = {
	name: "fileId",
	in: "path" as const,
	required: true,
	schema: OpaqueIdV1Schema,
};
const idempotencyParameter = {
	name: "Idempotency-Key",
	in: "header" as const,
	required: true,
	schema: z.string().regex(/^[A-Za-z0-9._~-]{1,128}$/),
};
const grantParameter = {
	name: "X-Platform-File-Grant",
	in: "header" as const,
	required: true,
	schema: z.string().min(1).max(16384),
};
const fileRoot = "/api/v1/conversations/{conversationId}/files";
export const fileOpenApiPathsV1 = {
	[fileRoot]: {
		post: {
			operationId: "createFileUpload",
			parameters: [conversationParameter, idempotencyParameter],
			requestBody: jsonBody(FileIntentRequestV1Schema),
			responses: { "201": jsonResponse(FileProjectionV1Schema) },
		},
	},
	[`${fileRoot}/limits`]: {
		get: {
			operationId: "readFileLimits",
			parameters: [conversationParameter],
			responses: { "200": jsonResponse(FileLimitsV1Schema) },
		},
	},
	[`${fileRoot}/{fileId}/access`]: {
		post: {
			operationId: "issueFileAccess",
			parameters: [conversationParameter, fileParameter, idempotencyParameter],
			requestBody: jsonBody(FileAccessRequestV1Schema),
			responses: { "200": jsonResponse(FileAccessResponseV1Schema) },
		},
	},
	[`${fileRoot}/{fileId}/complete`]: {
		post: {
			operationId: "completeFileUpload",
			parameters: [conversationParameter, fileParameter, grantParameter],
			requestBody: jsonBody(FileCompleteRequestV1Schema),
			responses: { "200": jsonResponse(FileProjectionV1Schema) },
		},
	},
	[`${fileRoot}/{fileId}/content`]: {
		put: {
			operationId: "uploadFileContent",
			parameters: [
				conversationParameter,
				fileParameter,
				grantParameter,
				{
					name: "Content-Length",
					in: "header" as const,
					required: true,
					schema: z.number().int().nonnegative(),
				},
			],
			requestBody: {
				required: true,
				content: { "*/*": { schema: z.string().meta({ format: "binary" }) } },
			},
			responses: {
				"204": { description: "Bytes uploaded; completion is still required" },
			},
		},
		get: {
			operationId: "downloadFileContent",
			parameters: [conversationParameter, fileParameter, grantParameter],
			responses: {
				"200": {
					description: "Authenticated file bytes",
					content: { "*/*": { schema: z.string().meta({ format: "binary" }) } },
				},
			},
		},
	},
};
export const fileExchangeOpenApiPathsV1 = {
	"/internal/v1/files/exchange": {
		post: {
			operationId: "exchangeExecutionFileAccess",
			parameters: [
				idempotencyParameter,
				{
					name: "Authorization",
					in: "header" as const,
					required: true,
					schema: z.string(),
				},
			],
			requestBody: jsonBody(FileExchangeRequestV1Schema),
			responses: { "200": jsonResponse(FileAccessResponseV1Schema) },
		},
	},
};
export const runtimeFileExchangeOpenApiPathsV1 = {
	"/internal/v1/files/runtime-exchange": {
		post: {
			operationId: "exchangeRuntimeFileAccess",
			parameters: [
				idempotencyParameter,
				{
					name: "Authorization",
					in: "header" as const,
					required: true,
					schema: z.string(),
				},
			],
			requestBody: jsonBody(RuntimeFileExchangeRequestSchema),
			responses: { "200": jsonResponse(FileAccessResponseV1Schema) },
		},
	},
};
