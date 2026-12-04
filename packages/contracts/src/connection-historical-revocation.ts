import { z } from "zod";

export const ConnectionHistoricalRevocationIdentifierV1Schema = z
	.string()
	.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
export const ConnectionHistoricalRevocationReferenceV1Schema = z
	.string()
	.regex(
		/^chr-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
	);
const identifier = ConnectionHistoricalRevocationIdentifierV1Schema;
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const source = {
	publisherId: identifier,
	sourceEnvironment: identifier,
	audience: identifier,
};
export const ConnectionHistoricalRevocationScopeV1Schema =
	z.strictObject(source);
export type ConnectionHistoricalRevocationScopeV1 = z.infer<
	typeof ConnectionHistoricalRevocationScopeV1Schema
>;

const original = {
	connectionAgentId: z.string().regex(/^[a-z0-9][a-z0-9-]{2,79}$/),
	registrationKeyHash: sha256,
};
export const ConnectionHistoricalRevocationSelectorV1Schema = z.strictObject({
	...original,
	consumerId: identifier.nullable(),
	clientId: identifier.nullable(),
	instanceId: identifier.nullable(),
	sourceEnvironment: source.sourceEnvironment,
	audience: source.audience,
});
export const ConnectionHistoricalRevocationPayloadV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	sourceContract: z.literal("connection-historical-revocation-v1"),
	...source,
	sourceReference: ConnectionHistoricalRevocationReferenceV1Schema,
	observedAt: z
		.string()
		.regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
		.refine((value) => {
			const time = Date.parse(value);
			return (
				!value.startsWith("0000") &&
				Number.isFinite(time) &&
				new Date(time).toISOString() === value
			);
		}),
	...original,
	consumerId: identifier,
	clientId: identifier,
	instanceId: identifier,
	registrationState: z.literal("revoked"),
	clientState: z.literal("revoked"),
	instanceState: z.literal("revoked"),
	uniqueRegistrationBinding: z.literal(true),
});
export const ConnectionHistoricalRevocationReceiptV1Schema =
	ConnectionHistoricalRevocationPayloadV1Schema.extend({
		kid: identifier,
		approvalRevision: identifier,
		keyThumbprint: sha256,
		jwsDigest: sha256,
	});
export const ConnectionHistoricalRevocationDistrustV1Schema =
	z.discriminatedUnion("kind", [
		z.strictObject({
			schemaVersion: z.literal(1),
			kind: z.literal("kid"),
			kid: identifier,
		}),
		z.strictObject({
			schemaVersion: z.literal(1),
			kind: z.literal("reference"),
			sourceReference: ConnectionHistoricalRevocationReferenceV1Schema,
		}),
	]);
export type ConnectionHistoricalRevocationDistrustV1 = z.infer<
	typeof ConnectionHistoricalRevocationDistrustV1Schema
>;
