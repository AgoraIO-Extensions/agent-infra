import {
	ConnectionHistoricalRevocationReceiptV1Schema,
	ConnectionHistoricalRevocationReferenceV1Schema,
	type ConnectionHistoricalRevocationScopeV1,
} from "@agent-infra/contracts/runtime";
import type { ConnectionHistoricalRevocationTargetV1 } from "./connection-historical-revocation-target.js";

type OriginalRegistration = Pick<
	ConnectionHistoricalRevocationTargetV1,
	| "connectionAgentId"
	| "registrationKeyHash"
	| "consumerId"
	| "clientId"
	| "instanceId"
>;

/** The deployed reader authenticates the Connection record identified by this reference. */
export type ConnectionHistoricalRevocationSourceV1 = (input: {
	readonly sourceReference: string;
	readonly target: OriginalRegistration;
}) => Promise<unknown>;

export interface ConnectionHistoricalRevocationDeploymentV1 {
	readonly scope: ConnectionHistoricalRevocationScopeV1;
	readonly read: ConnectionHistoricalRevocationSourceV1;
}

export type ConnectionHistoricalRevocationReceiptV1 = ReturnType<
	typeof ConnectionHistoricalRevocationReceiptV1Schema.parse
>;

export function isConnectionHistoricalRevocationReferenceV1(
	value: unknown,
): value is string {
	return ConnectionHistoricalRevocationReferenceV1Schema.safeParse(value)
		.success;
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
	target: OriginalRegistration,
): ConnectionHistoricalRevocationReceiptV1 | null {
	const parsed = ConnectionHistoricalRevocationReceiptV1Schema.safeParse(value);
	if (!parsed.success) return null;
	const receipt = parsed.data;
	if (
		receipt.sourceReference !== sourceReference ||
		Date.parse(receipt.observedAt) > Date.now() ||
		receipt.connectionAgentId !== target.connectionAgentId ||
		receipt.registrationKeyHash !== target.registrationKeyHash ||
		(target.consumerId !== null && receipt.consumerId !== target.consumerId) ||
		(target.clientId !== null && receipt.clientId !== target.clientId) ||
		(target.instanceId !== null && receipt.instanceId !== target.instanceId)
	)
		return null;
	return receipt;
}
