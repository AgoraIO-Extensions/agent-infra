import { z } from "zod";
import { ConnectionOAuthClientIdV1Schema } from "./common.ts";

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
	clientId: ConnectionOAuthClientIdV1Schema.nullable(),
	instanceId: identifier.nullable(),
	sourceEnvironment: source.sourceEnvironment,
	audience: source.audience,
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
