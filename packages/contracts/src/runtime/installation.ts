import { z } from "zod";
import { IdempotencyKeyV1Schema, OpaqueIdV1Schema } from "../index.ts";
import { PilotProtocolErrorV1Schema } from "../pilot/errors.ts";
import {
	RuntimeOAuthOriginalExecutionRefV1Schema,
	RuntimeOAuthScopeV1Schema,
} from "./oauth.ts";

export const ConnectionInstallationReferenceV1Schema =
	RuntimeOAuthOriginalExecutionRefV1Schema;
export type ConnectionInstallationReferenceV1 = z.infer<
	typeof ConnectionInstallationReferenceV1Schema
>;

export const ConnectionManualInstallationReadResponseV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	installation: z.strictObject({
		authorizationId: OpaqueIdV1Schema,
		status: z.enum([
			"preparing",
			"awaiting_confirmation",
			"confirmed",
			"revoked",
			"expired",
			"unknown",
		]),
		supplyState: z.enum([
			"pending",
			"sending",
			"confirmed",
			"unknown",
			"closed",
		]),
		registrationState: z.enum([
			"pending",
			"sending",
			"registered",
			"failed",
			"unknown",
			"closed",
		]),
		revokeState: z.enum([
			"not_required",
			"pending",
			"sending",
			"revoked",
			"unknown",
		]),
		reason: z.literal("authorization-expired").nullable(),
	}),
});

export const connectionInstallationAdministrationOpenApiPathsV1 = {
	"/internal/platform/v1/connection-manual-installations/{authorizationId}": {
		get: {
			operationId: "readConnectionManualInstallationV1",
			summary:
				"Read retained non-secret installation facts as a current system administrator",
			security: [{ PlatformSession: [] }],
			requestParams: {
				path: z.strictObject({ authorizationId: OpaqueIdV1Schema }),
				query: z.strictObject({}),
			},
			responses: {
				200: {
					description:
						"Retained local facts only; no credentials or remote-state claim",
					content: {
						"application/json": {
							schema: ConnectionManualInstallationReadResponseV1Schema,
						},
					},
				},
				400: { description: "Invalid authorization reference or query" },
				401: {
					description:
						"Current Platform browser session required; bearer authentication rejected",
				},
				403: {
					description: "Current configured system administrator required",
				},
				404: { description: "Installation unavailable" },
				503: { description: "Current authority unavailable" },
			},
		},
	},
};

export const connectionInstallationRefusalReasonHeader =
	"x-connection-installation-refusal-reason";

export const ConnectionInstallationAuthorizationStatusV1Schema = z.enum([
	"awaiting_confirmation",
	"confirmed",
	"revoked",
	"expired",
	"unknown",
]);
const ConnectionInstallationAuthorizationUrlV1Schema = z
	.string()
	.url()
	.max(8192)
	.refine((value) => {
		const url = new URL(value);
		return (
			url.protocol === "https:" && !url.username && !url.password && !url.hash
		);
	});
export const ConnectionInstallationCallbackStatusV1Schema = z.enum([
	"pending",
	"sending",
	"delivered",
	"unknown",
]);
export const ConnectionInstallationCallbackV1Schema = z.strictObject({
	stateHash: z.string().regex(/^[a-f0-9]{64}$/),
	runtimeOrigin: z
		.string()
		.url()
		.refine((value) => {
			const url = new URL(value);
			return (
				url.protocol === "https:" &&
				url.pathname === "/" &&
				!url.search &&
				!url.hash &&
				!url.username &&
				!url.password
			);
		}),
	expiresAt: z.number().int().positive().safe(),
	status: ConnectionInstallationCallbackStatusV1Schema,
	attemptId: OpaqueIdV1Schema.optional(),
	attemptExpiresAt: z.number().int().positive().safe().optional(),
});
export type ConnectionInstallationCallbackV1 = z.infer<
	typeof ConnectionInstallationCallbackV1Schema
>;

export const ConnectionInstallationAuthorizationV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	authorizationId: OpaqueIdV1Schema,
	confirmationRevision: OpaqueIdV1Schema,
	principal: z.strictObject({ kind: z.literal("user"), id: OpaqueIdV1Schema }),
	reference: ConnectionInstallationReferenceV1Schema,
	scope: RuntimeOAuthScopeV1Schema,
	status: ConnectionInstallationAuthorizationStatusV1Schema,
	expiresAt: z.number().int().positive().safe(),
	/** Short-lived OAuth entry point only; never a token, code, verifier, or secret. */
	authorizationUrl: ConnectionInstallationAuthorizationUrlV1Schema.optional(),
	callback: ConnectionInstallationCallbackV1Schema.optional(),
});
export type ConnectionInstallationAuthorizationV1 = z.infer<
	typeof ConnectionInstallationAuthorizationV1Schema
>;

export const ConnectionInstallationProjectionV1Schema =
	ConnectionInstallationAuthorizationV1Schema.pick({
		schemaVersion: true,
		authorizationId: true,
		status: true,
		expiresAt: true,
		authorizationUrl: true,
	});

export const ConnectionInstallationCommandV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	commandId: OpaqueIdV1Schema,
	authorizationId: OpaqueIdV1Schema,
	command: z.enum(["begin", "confirm", "status"]),
	requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
	status: z.enum(["pending", "sending", "completed", "unknown", "rejected"]),
	attemptId: OpaqueIdV1Schema.nullable(),
	attemptOwner: OpaqueIdV1Schema.nullable(),
	createdAt: z.number().int().positive().safe(),
	updatedAt: z.number().int().positive().safe(),
});
export const ConnectionInstallationCommandAttemptV1Schema = z.strictObject({
	commandId: OpaqueIdV1Schema,
	attemptId: OpaqueIdV1Schema,
	attemptOwner: OpaqueIdV1Schema,
});
export const ConnectionInstallationBeginRequestV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	executionId: OpaqueIdV1Schema,
});
export const ConnectionInstallationConfirmRequestV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
});
export type ConnectionInstallationCommandV1 = z.infer<
	typeof ConnectionInstallationCommandV1Schema
>;

export const ConnectionInstallationV1SchemaDefinitions = {
	ConnectionInstallationReferenceV1: ConnectionInstallationReferenceV1Schema,
	ConnectionInstallationCallbackV1: ConnectionInstallationCallbackV1Schema,
	ConnectionInstallationAuthorizationV1:
		ConnectionInstallationAuthorizationV1Schema,
	ConnectionInstallationProjectionV1: ConnectionInstallationProjectionV1Schema,
	ConnectionInstallationCommandV1: ConnectionInstallationCommandV1Schema,
	ConnectionInstallationCommandAttemptV1:
		ConnectionInstallationCommandAttemptV1Schema,
	ConnectionInstallationBeginRequestV1:
		ConnectionInstallationBeginRequestV1Schema,
	ConnectionInstallationConfirmRequestV1:
		ConnectionInstallationConfirmRequestV1Schema,
};

const browserHeaders = z.strictObject({
	Origin: z.url(),
	"X-Platform-CSRF": z.literal("1"),
	"Sec-Fetch-Site": z.literal("same-origin").optional(),
});
const commandHeaders = browserHeaders.extend({
	"Idempotency-Key": IdempotencyKeyV1Schema,
});
const response = {
	description:
		"Platform installation confirmation fact; no credential or Connection Grant",
	content: {
		"application/json": { schema: ConnectionInstallationProjectionV1Schema },
	},
};
export const connectionInstallationOpenApiPathsV1 = {
	"/api/connection-installations": {
		post: {
			operationId: "beginPlatformConnectionInstallationV1",
			security: [{ PlatformSession: [] }],
			requestParams: { header: commandHeaders },
			requestBody: {
				required: true,
				content: {
					"application/json": {
						schema: ConnectionInstallationBeginRequestV1Schema,
					},
				},
			},
			responses: {
				202: response,
				409: {
					description:
						"Installation is unsupported in this Session or needs administrator review (ACTION_UNAVAILABLE), or the idempotency key conflicts (INVALID_REQUEST)",
					headers: {
						[connectionInstallationRefusalReasonHeader]: {
							required: false,
							schema: { type: "string", enum: ["unsupported_session"] },
						},
					},
					content: {
						"application/json": { schema: PilotProtocolErrorV1Schema },
					},
				},
			},
		},
	},
	"/api/connection-installations/{authorizationId}/confirm": {
		post: {
			operationId: "confirmPlatformConnectionInstallationV1",
			security: [{ PlatformSession: [] }],
			requestParams: {
				path: z.strictObject({ authorizationId: OpaqueIdV1Schema }),
				header: commandHeaders,
			},
			requestBody: {
				required: true,
				content: {
					"application/json": {
						schema: ConnectionInstallationConfirmRequestV1Schema,
					},
				},
			},
			responses: { 202: response },
		},
	},
	"/api/connection-installations/{authorizationId}": {
		post: {
			operationId: "readPlatformConnectionInstallationV1",
			security: [{ PlatformSession: [] }],
			requestParams: {
				path: z.strictObject({ authorizationId: OpaqueIdV1Schema }),
				header: browserHeaders,
			},
			responses: { 200: response },
		},
	},
};
