import { describe, expect, it, vi } from "vitest";
import {
	parseConnectionHistoricalRevocationReceiptV1,
	resolveConnectionHistoricalRevocationReceiptV1,
} from "./connection-historical-revocation-source.js";
import type { ConnectionHistoricalRevocationTargetV1 } from "./connection-historical-revocation-target.js";

const target: ConnectionHistoricalRevocationTargetV1 = {
	authorizationId: "install-original",
	authorizationRevision: 5,
	confirmationRevision: "confirmation-original",
	installationRevision: 6,
	associationRevision: 2,
	userId: "employee-a",
	agentId: "agent-a",
	connectionAgentId: "consumer-owner-a",
	registrationKeyHash: "1".repeat(64),
	templateDigest: "2".repeat(64),
	command: "prepare",
	commandStatus: "unknown",
	commandId: "original-command",
	commandKeyHash: "3".repeat(64),
	commandRequestDigest: "4".repeat(64),
	consumerId: null,
	clientId: null,
	instanceId: null,
};
const sourceReference = "chr-aabbccdd-eeff-4444-8999-abcdef012345";
const scope = {
	publisherId: "publisher",
	sourceEnvironment: "source-test",
	audience: "platform-test",
};
const receipt = {
	schemaVersion: 1,
	sourceContract: "connection-historical-revocation-v1",
	...scope,
	kid: "key-a",
	approvalRevision: "approval-r1",
	keyThumbprint: "ab".repeat(32),
	jwsDigest: "ba".repeat(32),
	sourceReference,
	observedAt: "2026-01-02T03:04:05.000Z",
	connectionAgentId: target.connectionAgentId,
	registrationKeyHash: target.registrationKeyHash,
	clientId: "client-a",
	instanceId: "instance-a",
	consumerId: "consumer-a",
	registrationState: "revoked",
	clientState: "revoked",
	instanceState: "revoked",
	uniqueRegistrationBinding: true,
} as const;

describe("historical Connection revocation evidence", () => {
	it("looks up only the original remote registration and accepts a unique binding after a lost response", async () => {
		const source = vi.fn().mockResolvedValue(receipt);
		await expect(
			resolveConnectionHistoricalRevocationReceiptV1({
				deployment: { scope, read: source },
				sourceReference,
				target,
			}),
		).resolves.toEqual(receipt);
		expect(source).toHaveBeenCalledExactlyOnceWith({
			sourceReference,
			target: {
				connectionAgentId: target.connectionAgentId,
				registrationKeyHash: target.registrationKeyHash,
				clientId: null,
				instanceId: null,
				consumerId: null,
			},
		});
	});
	it.each([
		{ registrationState: "unknown" },
		{ clientState: "active" },
		{ instanceState: "unknown" },
		{ uniqueRegistrationBinding: false },
		{ connectionAgentId: "other-owner" },
		{ registrationKeyHash: "5".repeat(64) },
		{ sourceReference: "other-record" },
		{ sourceContract: "" },
		{ observedAt: "2026-02-31T12:00:00Z" },
		{ observedAt: "9999-01-01T00:00:00Z" },
		{ consumerId: "" },
		{ instanceId: null },
		{ extraFact: "unapproved" },
	])(
		"leaves the command unsettled for incomplete or inconsistent evidence %o",
		(change) => {
			expect(
				parseConnectionHistoricalRevocationReceiptV1(
					{ ...receipt, ...change },
					sourceReference,
					target,
				),
			).toBeNull();
		},
	);
	it.each(["consumerId", "instanceId", "clientId"] as const)(
		"requires the exact saved %s",
		(key) => {
			expect(
				parseConnectionHistoricalRevocationReceiptV1(receipt, sourceReference, {
					...target,
					[key]: "different",
				}),
			).toBeNull();
		},
	);
	it("leaves the command unsettled if the reader is missing or cannot authenticate and rejects a URL before lookup", async () => {
		const source = vi.fn().mockRejectedValue(new Error("unavailable"));
		await expect(
			resolveConnectionHistoricalRevocationReceiptV1({
				sourceReference,
				target,
			}),
		).resolves.toBeNull();
		await expect(
			resolveConnectionHistoricalRevocationReceiptV1({
				sourceReference: "https://example.invalid/r",
				target,
				deployment: { scope, read: source },
			}),
		).resolves.toBeNull();
		expect(source).not.toHaveBeenCalled();
		await expect(
			resolveConnectionHistoricalRevocationReceiptV1({
				sourceReference,
				target,
				deployment: { scope, read: source },
			}),
		).resolves.toBeNull();
		expect(source).toHaveBeenCalledOnce();
	});
});
