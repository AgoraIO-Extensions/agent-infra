import {
	requireAgentManagementExactKeys,
	snapshotAgentManagementDataObject,
} from "./agent-management-input.js";
import type { ConnectionHistoricalRevocationTargetV1 } from "./connection-historical-revocation-target.js";

export type ConnectionHistoricalRevocationOriginalV1 = Pick<
	ConnectionHistoricalRevocationTargetV1,
	| "connectionAgentId"
	| "registrationKeyHash"
	| "consumerId"
	| "clientId"
	| "instanceId"
>;

export interface ConnectionHistoricalRevocationScopeV1 {
	readonly publisherId: string;
	readonly sourceEnvironment: string;
	readonly audience: string;
}

export type ConnectionHistoricalRevocationDistrustV1 =
	| { readonly schemaVersion: 1; readonly kind: "kid"; readonly kid: string }
	| {
			readonly schemaVersion: 1;
			readonly kind: "reference";
			readonly sourceReference: string;
	  };

/** The deployed reader authenticates the Connection record identified by this reference. */
export type ConnectionHistoricalRevocationSourceV1 = (input: {
	readonly sourceReference: string;
	readonly target: ConnectionHistoricalRevocationOriginalV1;
}) => Promise<unknown>;

export interface ConnectionHistoricalRevocationDeploymentV1 {
	readonly scope: ConnectionHistoricalRevocationScopeV1;
	readonly read: ConnectionHistoricalRevocationSourceV1;
}

export interface ConnectionHistoricalRevocationReceiptV1
	extends ConnectionHistoricalRevocationScopeV1 {
	readonly schemaVersion: 1;
	readonly sourceReference: string;
	readonly sourceContract: "connection-historical-revocation-v1";
	readonly observedAt: string;
	readonly connectionAgentId: string;
	readonly registrationKeyHash: string;
	readonly consumerId: string;
	readonly clientId: string;
	readonly instanceId: string;
	readonly registrationState: "revoked";
	readonly clientState: "revoked";
	readonly instanceState: "revoked";
	readonly uniqueRegistrationBinding: true;
	readonly kid: string;
	readonly approvalRevision: string;
	readonly keyThumbprint: string;
	readonly jwsDigest: string;
}

export function isConnectionHistoricalRevocationReferenceV1(
	value: unknown,
): value is string {
	return (
		typeof value === "string" &&
		/^chr-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
			value,
		)
	);
}

function identifier(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)
	);
}

function sha256(value: unknown): value is string {
	return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export async function resolveConnectionHistoricalRevocationReceiptV1(input: {
	readonly deployment?: ConnectionHistoricalRevocationDeploymentV1;
	readonly sourceReference: string;
	readonly target: ConnectionHistoricalRevocationTargetV1;
}): Promise<ConnectionHistoricalRevocationReceiptV1 | null> {
	const { deployment, sourceReference, target } = input;
	if (
		!deployment ||
		!isConnectionHistoricalRevocationReferenceV1(sourceReference)
	)
		return null;
	const {
		connectionAgentId,
		registrationKeyHash,
		consumerId,
		clientId,
		instanceId,
	} = target;
	try {
		const value = await deployment.read({
			sourceReference,
			target: {
				connectionAgentId,
				registrationKeyHash,
				consumerId,
				clientId,
				instanceId,
			},
		});
		const receipt = parseConnectionHistoricalRevocationReceiptV1(
			value,
			sourceReference,
			target,
		);
		return receipt?.publisherId === deployment.scope.publisherId &&
			receipt.sourceEnvironment === deployment.scope.sourceEnvironment &&
			receipt.audience === deployment.scope.audience
			? receipt
			: null;
	} catch {
		return null;
	}
}

export function parseConnectionHistoricalRevocationReceiptV1(
	value: unknown,
	sourceReference: string,
	target: ConnectionHistoricalRevocationOriginalV1,
): ConnectionHistoricalRevocationReceiptV1 | null {
	try {
		const facts = snapshotAgentManagementDataObject(value);
		if (Object.hasOwn(value as object, "__proto__")) return null;
		requireAgentManagementExactKeys(facts, [
			"schemaVersion",
			"sourceContract",
			"publisherId",
			"sourceEnvironment",
			"audience",
			"sourceReference",
			"observedAt",
			"connectionAgentId",
			"registrationKeyHash",
			"consumerId",
			"clientId",
			"instanceId",
			"registrationState",
			"clientState",
			"instanceState",
			"uniqueRegistrationBinding",
			"kid",
			"approvalRevision",
			"keyThumbprint",
			"jwsDigest",
		]);
		if (
			facts.schemaVersion !== 1 ||
			facts.sourceContract !== "connection-historical-revocation-v1" ||
			!isConnectionHistoricalRevocationReferenceV1(sourceReference) ||
			facts.sourceReference !== sourceReference ||
			!identifier(facts.publisherId) ||
			!identifier(facts.sourceEnvironment) ||
			!identifier(facts.audience) ||
			!identifier(facts.kid) ||
			!identifier(facts.approvalRevision) ||
			!sha256(facts.jwsDigest) ||
			!sha256(facts.keyThumbprint) ||
			typeof facts.observedAt !== "string" ||
			!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(facts.observedAt) ||
			facts.observedAt.startsWith("0000") ||
			facts.connectionAgentId !== target.connectionAgentId ||
			!/^[a-z0-9][a-z0-9-]{2,79}$/.test(target.connectionAgentId) ||
			facts.registrationKeyHash !== target.registrationKeyHash ||
			!sha256(facts.registrationKeyHash) ||
			!identifier(facts.consumerId) ||
			typeof facts.clientId !== "string" ||
			!/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/.test(facts.clientId) ||
			!identifier(facts.instanceId) ||
			(target.consumerId !== null && facts.consumerId !== target.consumerId) ||
			(target.clientId !== null && facts.clientId !== target.clientId) ||
			(target.instanceId !== null && facts.instanceId !== target.instanceId) ||
			facts.registrationState !== "revoked" ||
			facts.clientState !== "revoked" ||
			facts.instanceState !== "revoked" ||
			facts.uniqueRegistrationBinding !== true
		)
			return null;
		const observed = new Date(facts.observedAt);
		if (
			observed.getTime() > Date.now() ||
			observed.toISOString() !== facts.observedAt
		)
			return null;
		// Every property was captured from own data fields and checked above.
		return facts as unknown as ConnectionHistoricalRevocationReceiptV1;
	} catch {
		return null;
	}
}
