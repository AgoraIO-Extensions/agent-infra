import { z } from "zod";
import { OpaqueIdV1Schema } from "./index.ts";

const size = z.number().int().nonnegative();
const archiveKind = z.enum(["full", "delta"]);
const part = z.strictObject({
	sizeBytes: size,
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export const WorkspaceCheckpointOperationIdV1Schema = z.uuid();
const uploadAttributes = { baseSequence: size, workspaceBytes: size };
export const WorkspaceCheckpointUploadV1Schema = z.union([
	z.strictObject({
		kind: archiveKind,
		...uploadAttributes,
		parts: z.array(part).min(1).max(128),
	}),
	z.strictObject({ kind: z.literal("over_limit"), ...uploadAttributes }),
]);
export const WorkspaceCheckpointWriteResultV1Schema = z.strictObject({
	outcome: z.enum(["saved", "over_limit"]),
	sequence: size,
});
export const WorkspaceCheckpointReserveResultV1Schema = z.union([
	z.strictObject({
		outcome: z.literal("upload"),
		sequence: size,
		received: z.array(z.boolean()),
	}),
	z.strictObject({ outcome: z.literal("full_required") }),
	WorkspaceCheckpointWriteResultV1Schema,
]);
export const WorkspaceCheckpointRestoreV1Schema = z.strictObject({
	sequence: size,
	chain: z.array(
		z.strictObject({
			sequence: size,
			kind: archiveKind,
			workspaceBytes: size,
			parts: z.array(part),
		}),
	),
});

const root =
	"/internal/v1/files/conversations/{conversationId}/checkpoints/{purpose}";
const parameters = (purpose: z.ZodType) => [
	{
		name: "conversationId",
		in: "path" as const,
		required: true,
		schema: OpaqueIdV1Schema,
	},
	{ name: "purpose", in: "path" as const, required: true, schema: purpose },
	{
		name: "Authorization",
		in: "header" as const,
		required: true,
		schema: z.string(),
	},
	{
		name: "X-Platform-Checkpoint-Operation",
		in: "header" as const,
		required: true,
		schema: WorkspaceCheckpointOperationIdV1Schema,
	},
];
const writeParameters = parameters(z.enum(["round", "lifecycle"]));
const restoreParameters = parameters(z.literal("restore"));
const partIndex = {
	name: "part",
	in: "path" as const,
	required: true,
	schema: size,
};
const bytes = {
	"application/octet-stream": { schema: z.string().meta({ format: "binary" }) },
};
const jsonResponse = (schema: z.ZodType) => ({
	description: "Checkpoint metadata",
	content: { "application/json": { schema } },
});
const unavailable = {
	description: "Operation, authorization or selected object unavailable",
};

export const workspaceCheckpointFilePathsV1 = {
	[root]: {
		post: {
			operationId: "reserveWorkspaceCheckpoint",
			parameters: writeParameters,
			requestBody: {
				required: true,
				content: {
					"application/json": { schema: WorkspaceCheckpointUploadV1Schema },
				},
			},
			responses: {
				"200": jsonResponse(WorkspaceCheckpointReserveResultV1Schema),
				"404": unavailable,
			},
		},
		get: {
			operationId: "readWorkspaceCheckpointRestore",
			parameters: restoreParameters,
			responses: {
				"200": jsonResponse(WorkspaceCheckpointRestoreV1Schema),
				"404": unavailable,
			},
		},
	},
	[`${root}/parts/{part}`]: {
		put: {
			operationId: "uploadWorkspaceCheckpointPart",
			parameters: [
				...writeParameters,
				partIndex,
				{
					name: "Content-Length",
					in: "header" as const,
					required: true,
					schema: size,
				},
			],
			requestBody: { required: true, content: bytes },
			responses: {
				"204": { description: "Part fixed to an object version" },
				"404": unavailable,
			},
		},
		get: {
			operationId: "downloadWorkspaceCheckpointPart",
			description:
				"Index is zero-based across the ordered recovery chain, including all parts of each archive in order.",
			parameters: [...restoreParameters, partIndex],
			responses: {
				"200": {
					description: "Part bytes from the fixed version",
					content: bytes,
				},
				"404": unavailable,
			},
		},
	},
	[`${root}/confirm`]: {
		post: {
			operationId: "confirmWorkspaceCheckpoint",
			parameters: writeParameters,
			responses: {
				"200": jsonResponse(WorkspaceCheckpointWriteResultV1Schema),
				"404": unavailable,
			},
		},
	},
};
