import { z } from "zod";
import { OpaqueIdV1Schema } from "./index.ts";

const size = z.number().int().nonnegative();
export const workspaceCheckpointLimitBytesV1 = 10 * 1024 ** 3;
const archiveKind = z.enum(["full", "delta"]);
const part = z.strictObject({
	sizeBytes: size,
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export const WorkspaceCheckpointOperationIdV1Schema = z.uuid();
export const WorkspaceCheckpointRoundBindingV1Schema = z.strictObject({
	operationId: WorkspaceCheckpointOperationIdV1Schema,
	sequence: size.positive(),
	baseSequence: size,
});
export type WorkspaceCheckpointRoundBindingV1 = z.infer<
	typeof WorkspaceCheckpointRoundBindingV1Schema
>;
const uploadAttributes = { baseSequence: size, workspaceBytes: size };
export const WorkspaceCheckpointUploadV1Schema = z.union([
	z.strictObject({
		kind: archiveKind,
		...uploadAttributes,
		parts: z.array(part).min(1).max(128),
	}),
	z.strictObject({ kind: z.literal("over_limit"), ...uploadAttributes }),
]);
export type WorkspaceCheckpointUploadV1 = z.infer<
	typeof WorkspaceCheckpointUploadV1Schema
>;
export const WorkspaceCheckpointWriteResultV1Schema = z.strictObject({
	outcome: z.enum(["saved", "over_limit"]),
	sequence: size,
});
export type WorkspaceCheckpointWriteResultV1 = z.infer<
	typeof WorkspaceCheckpointWriteResultV1Schema
>;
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

export type WorkspaceCheckpointRestoreV1 = z.infer<
	typeof WorkspaceCheckpointRestoreV1Schema
>;

const immutableImage = z.string().regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/);
export const WorkspaceCheckpointPodProfileV1Schema = z
	.strictObject({
		namespace: z.string().regex(/^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/),
		templateImage: immutableImage,
		initImage: immutableImage,
		volumeBytes: z.number().int().gt(workspaceCheckpointLimitBytesV1),
		ephemeralStorageBytes: z.number().int().positive(),
	})
	.refine((profile) => profile.ephemeralStorageBytes > profile.volumeBytes);
export type WorkspaceCheckpointPodProfileV1 = z.infer<
	typeof WorkspaceCheckpointPodProfileV1Schema
>;

export const WorkspaceCheckpointRestoreAdmissionV1Schema = z.union([
	z.strictObject({
		operationId: WorkspaceCheckpointOperationIdV1Schema,
		sequence: z.literal(0),
	}),
	z.strictObject({
		operationId: WorkspaceCheckpointOperationIdV1Schema,
		sequence: z.number().int().positive(),
		chainSha256: part.shape.sha256,
	}),
]);
export type WorkspaceCheckpointRestoreAdmissionV1 = z.infer<
	typeof WorkspaceCheckpointRestoreAdmissionV1Schema
>;

export const WorkspaceCheckpointRestoreEvidenceV1Schema = z.union([
	z.strictObject({
		schemaVersion: z.literal(1),
		podUid: OpaqueIdV1Schema,
		sequence: z.literal(0),
	}),
	z.strictObject({
		schemaVersion: z.literal(1),
		podUid: OpaqueIdV1Schema,
		sequence: z.number().int().positive(),
		chainSha256: part.shape.sha256,
	}),
]);
export type WorkspaceCheckpointRestoreEvidenceV1 = z.infer<
	typeof WorkspaceCheckpointRestoreEvidenceV1Schema
>;

export const WorkspaceCheckpointArchiveManifestV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	sequence: z.number().int().positive(),
	baseSequence: size,
	kind: archiveKind,
	deletePaths: z.array(z.string()),
});

export type WorkspaceCheckpointArchiveManifestV1 = z.infer<
	typeof WorkspaceCheckpointArchiveManifestV1Schema
>;
export const WorkspaceCheckpointControlBindingV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	requestId: OpaqueIdV1Schema,
	agentId: OpaqueIdV1Schema,
	sessionId: OpaqueIdV1Schema,
	sandboxId: OpaqueIdV1Schema,
	podUid: OpaqueIdV1Schema,
	sessionGeneration: z.number().int().positive(),
	resourceFence: z.number().int().positive(),
	intentId: WorkspaceCheckpointOperationIdV1Schema,
	itemId: OpaqueIdV1Schema,
	leaseOwner: OpaqueIdV1Schema,
	deliveryFence: z.number().int().positive(),
});

export const WorkspaceCheckpointProofIdV1Schema = z
	.string()
	.min(1)
	.max(256)
	.regex(/^[A-Za-z0-9._~:-]+$/);

export const WorkspaceCheckpointControlActionV1Schema = z.discriminatedUnion(
	"action",
	[
		WorkspaceCheckpointControlBindingV1Schema.extend({
			action: z.literal("read_restore"),
			expectedPhase: z.literal("prepare"),
		}),
		WorkspaceCheckpointControlBindingV1Schema.extend({
			action: z.literal("freeze"),
			expectedPhase: z.literal("freezing"),
		}),
		WorkspaceCheckpointControlBindingV1Schema.extend({
			action: z.literal("save"),
			expectedPhase: z.literal("saving"),
			proofId: WorkspaceCheckpointProofIdV1Schema,
			operationId: WorkspaceCheckpointOperationIdV1Schema,
			sequence: z.number().int().positive(),
		}),
		WorkspaceCheckpointControlBindingV1Schema.extend({
			action: z.literal("resume"),
			expectedPhase: z.literal("resuming"),
			proofId: WorkspaceCheckpointProofIdV1Schema,
		}),
	],
);
export type WorkspaceCheckpointControlActionV1 = z.infer<
	typeof WorkspaceCheckpointControlActionV1Schema
>;

export const WorkspaceCheckpointControlGrantV1Schema = z
	.string()
	.max(16384)
	.regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

// A 16 KiB base64url grant contains at most 12 KiB of JSON. This bound
// leaves room to escape every echoed code unit plus the bounded action result.
export const workspaceCheckpointHostResponseLimitBytesV1 = 96 * 1024;

export const workspaceCheckpointHostControlPathV1 =
	"/internal/runtime/v1/workspace-checkpoints/control";
const [readRestore, freeze, save, resume] =
	WorkspaceCheckpointControlActionV1Schema.options;
const grant = WorkspaceCheckpointControlGrantV1Schema;
export const WorkspaceCheckpointHostRequestV1Schema = z.discriminatedUnion(
	"action",
	[
		readRestore.extend({ grant }),
		freeze.extend({ grant }),
		save.extend({ grant }),
		resume.extend({ grant }),
	],
);
export const WorkspaceCheckpointHostResponseV1Schema = z.discriminatedUnion(
	"action",
	[
		readRestore.extend({ result: WorkspaceCheckpointRestoreEvidenceV1Schema }),
		freeze.extend({
			result: z.strictObject({ proofId: WorkspaceCheckpointProofIdV1Schema }),
		}),
		save.extend({ result: z.strictObject({ outcome: z.literal("accepted") }) }),
		resume.extend({
			result: z.strictObject({
				outcome: z.literal("resumed"),
				proofId: WorkspaceCheckpointProofIdV1Schema,
			}),
		}),
	],
);

export const workspaceCheckpointControlAdmissionPathV1 =
	"/internal/v1/runtime/workspace-checkpoints/admissions";
export const WorkspaceCheckpointControlAdmissionV1Schema = z.strictObject({
	request: WorkspaceCheckpointControlActionV1Schema,
	grant: WorkspaceCheckpointControlGrantV1Schema,
	retryUnstarted: z.boolean().optional(),
});
export const WorkspaceCheckpointControlAdmissionResultV1Schema = z.strictObject(
	{
		outcome: z.enum(["execute", "verify"]),
	},
);

export const WorkspaceCheckpointControlGrantClaimsV1Schema = z.strictObject({
	issuer: z.string().min(1).max(512),
	audience: z.literal("session_workspace_checkpoint_control"),
	issuedAt: z.number().int().positive(),
	expiresAt: z.number().int().positive(),
	request: WorkspaceCheckpointControlActionV1Schema,
});

export function canonicalWorkspaceCheckpointChainV1(
	value: WorkspaceCheckpointRestoreV1,
): string {
	return JSON.stringify([
		value.sequence,
		value.chain.map(({ sequence, kind, workspaceBytes, parts }) => [
			sequence,
			kind,
			workspaceBytes,
			parts.map(({ sizeBytes, sha256 }) => [sizeBytes, sha256]),
		]),
	]);
}

const root =
	"/internal/v1/files/conversations/{conversationId}/checkpoints/{purpose}";
export const workspaceCheckpointFileSecurityV1 = {
	WorkspaceCheckpointBearer: { type: "http", scheme: "bearer" },
} as const;
const security = [{ WorkspaceCheckpointBearer: [] }];
const operationHeader = {
	"X-Platform-Checkpoint-Operation": WorkspaceCheckpointOperationIdV1Schema,
};
const archivePodHeader = {
	"X-Platform-Archive-Pod-Uid":
		WorkspaceCheckpointOperationIdV1Schema.optional(),
};
const writePurpose = z.enum(["round", "lifecycle", "archive"]);
const restorePurpose = z.literal("restore");
const path = (purpose: z.ZodType, parts = {}) =>
	z.strictObject({
		conversationId: OpaqueIdV1Schema,
		purpose,
		...parts,
	});
const requestParams = (purpose: z.ZodType) => ({
	path: path(purpose),
	header: z.strictObject(
		purpose === writePurpose
			? { ...operationHeader, ...archivePodHeader }
			: operationHeader,
	),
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
	[workspaceCheckpointControlAdmissionPathV1]: {
		post: {
			operationId: "admitWorkspaceCheckpointControl",
			description:
				"Admit an original Pod's checkpoint side effect under the live Worker lease",
			security,
			requestBody: {
				required: true,
				content: {
					"application/json": {
						schema: WorkspaceCheckpointControlAdmissionV1Schema,
					},
				},
			},
			responses: {
				"200": jsonResponse(WorkspaceCheckpointControlAdmissionResultV1Schema),
				"404": unavailable,
			},
		},
	},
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
					...archivePodHeader,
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
