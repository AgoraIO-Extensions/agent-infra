import { ConnectionRegistrationReceiptV1Schema } from "@agent-infra/contracts/runtime";
import {
	requireAgentManagementExactKeys,
	snapshotAgentManagementDataObject,
} from "./agent-management-input.js";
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

/** Nonsecret facts about one original registration, normalized by the approved reader. */
export interface ConnectionHistoricalRevocationReceiptV1 {
	readonly sourceReference: string;
	readonly sourceContract: string;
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
}

export function isConnectionHistoricalRevocationReferenceV1(
	value: unknown,
): value is string {
	return (
		typeof value === "string" &&
		/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}$/.test(value)
	);
}

export async function resolveConnectionHistoricalRevocationReceiptV1(input: {
	readonly source?: ConnectionHistoricalRevocationSourceV1 | undefined;
	readonly sourceReference: string;
	readonly target: ConnectionHistoricalRevocationTargetV1;
}): Promise<ConnectionHistoricalRevocationReceiptV1 | null> {
	const { source, sourceReference, target } = input;
	if (!source || !isConnectionHistoricalRevocationReferenceV1(sourceReference))
		return null;
	const {
		connectionAgentId,
		registrationKeyHash,
		consumerId,
		clientId,
		instanceId,
	} = target;
	try {
		const value = await source({
			sourceReference,
			target: {
				connectionAgentId,
				registrationKeyHash,
				consumerId,
				clientId,
				instanceId,
			},
		});
		return parseConnectionHistoricalRevocationReceiptV1(
			value,
			sourceReference,
			target,
		);
	} catch {
		return null;
	}
}

export function parseConnectionHistoricalRevocationReceiptV1(
	value: unknown,
	sourceReference: string,
	target: ConnectionHistoricalRevocationTargetV1,
): ConnectionHistoricalRevocationReceiptV1 | null {
	const {
		connectionAgentId,
		registrationKeyHash,
		consumerId,
		clientId,
		instanceId,
	} = target;
	try {
		const facts = snapshotAgentManagementDataObject(value);
		requireAgentManagementExactKeys(facts, [
			"sourceReference",
			"sourceContract",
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
		]);
		const ids = ConnectionRegistrationReceiptV1Schema.pick({
			consumerId: true,
			clientId: true,
			instanceId: true,
		}).safeParse({
			consumerId: facts.consumerId,
			clientId: facts.clientId,
			instanceId: facts.instanceId,
		});
		if (
			!isConnectionHistoricalRevocationReferenceV1(sourceReference) ||
			facts.sourceReference !== sourceReference ||
			!isConnectionHistoricalRevocationReferenceV1(facts.sourceContract) ||
			typeof facts.observedAt !== "string" ||
			!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(facts.observedAt) ||
			facts.connectionAgentId !== connectionAgentId ||
			facts.registrationKeyHash !== registrationKeyHash ||
			!ids.success ||
			(consumerId !== null && facts.consumerId !== consumerId) ||
			(clientId !== null && facts.clientId !== clientId) ||
			(instanceId !== null && facts.instanceId !== instanceId) ||
			facts.registrationState !== "revoked" ||
			facts.clientState !== "revoked" ||
			facts.instanceState !== "revoked" ||
			facts.uniqueRegistrationBinding !== true
		)
			return null;
		const observed = new Date(facts.observedAt);
		const canonical = observed.toISOString();
		if (
			observed.getTime() > Date.now() ||
			(canonical !== facts.observedAt &&
				canonical.replace(".000Z", "Z") !== facts.observedAt)
		)
			return null;
		return {
			sourceReference,
			sourceContract: facts.sourceContract,
			observedAt: canonical,
			connectionAgentId,
			registrationKeyHash,
			...ids.data,
			registrationState: "revoked",
			clientState: "revoked",
			instanceState: "revoked",
			uniqueRegistrationBinding: true,
		};
	} catch {
		return null;
	}
}
