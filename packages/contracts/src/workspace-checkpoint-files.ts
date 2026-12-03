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
export const workspaceCheckpointFileSecurityV1 = {
	WorkspaceCheckpointBearer: { type: "http", scheme: "bearer" },
} as const;
const security = [{ WorkspaceCheckpointBearer: [] }];
const operationHeader = {
	"X-Platform-Checkpoint-Operation": WorkspaceCheckpointOperationIdV1Schema,
};
const writePurpose = z.enum(["round", "lifecycle"]);
const restorePurpose = z.literal("restore");
const path = (purpose: z.ZodType, parts = {}) =>
	z.strictObject({
		conversationId: OpaqueIdV1Schema,
		purpose,
		...parts,
	});
const requestParams = (purpose: z.ZodType) => ({
	path: path(purpose),
	header: z.strictObject(operationHeader),
});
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
			security,
			requestParams: requestParams(writePurpose),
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
			security,
			requestParams: requestParams(restorePurpose),
			responses: {
				"200": jsonResponse(WorkspaceCheckpointRestoreV1Schema),
				"404": unavailable,
			},
		},
	},
	[`${root}/parts/{part}`]: {
		put: {
			operationId: "uploadWorkspaceCheckpointPart",
			security,
			requestParams: {
				path: path(writePurpose, { part: size }),
				header: z.strictObject({
					...operationHeader,
					"Content-Length": size,
				}),
			},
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
			security,
			requestParams: {
				...requestParams(restorePurpose),
				path: path(restorePurpose, { part: size }),
			},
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
			security,
			requestParams: requestParams(writePurpose),
			responses: {
				"200": jsonResponse(WorkspaceCheckpointWriteResultV1Schema),
				"404": unavailable,
			},
		},
	},
};
