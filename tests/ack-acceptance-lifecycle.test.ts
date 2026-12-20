import assert from "node:assert/strict";
import { test } from "node:test";
import {
	acceptanceCancellation,
	closeAcceptanceBrowsers,
	releaseAcceptanceResources,
	withAcceptanceCredential,
} from "../deploy/ack/acceptance-lifecycle.ts";

test("cancellation waits for the already issued credential and in-flight writes before release", async () => {
	const cancellation = acceptanceCancellation();
	const pending = Promise.withResolvers<void>();
	const sent = Promise.withResolvers<void>();
	const calls: string[] = [];
	const run = withAcceptanceCredential({
		cancellation,
		issue: async () => {
			calls.push("issue");
			return "synthetic-credential";
		},
		exercise: async (credential) => {
			assert.equal(credential, "synthetic-credential");
			await cancellation.request("POST", async () => {
				calls.push("write started");
				sent.resolve();
				await pending.promise;
				calls.push("write settled");
			});
			await cancellation.request("POST", async () => {
				assert.fail("cancelled flow admitted a second write");
			});
		},
		release: async (credential) => {
			assert.equal(credential, "synthetic-credential");
			calls.push("release");
		},
	});
	const result = assert.rejects(run, { message: "ACCEPTANCE_CANCELLED" });
	await sent.promise;
	cancellation.cancel();
	await assert.rejects(
		cancellation.request("GET", async () => assert.fail("cancelled read")),
		{
			message: "ACCEPTANCE_CANCELLED",
		},
	);
	assert.deepEqual(calls, ["issue", "write started"]);
	pending.resolve();
	await result;
	assert.deepEqual(calls, [
		"issue",
		"write started",
		"write settled",
		"release",
	]);
});

test("a late credential issue is released after cancellation without exercising it", async () => {
	const cancellation = acceptanceCancellation();
	const issued = Promise.withResolvers<string>();
	const released: string[] = [];
	const result = withAcceptanceCredential({
		cancellation,
		issue: () => issued.promise,
		exercise: async () => assert.fail("cancelled credential exercised"),
		release: async (credential) => {
			released.push(credential);
		},
	});
	const rejected = assert.rejects(result, { message: "ACCEPTANCE_CANCELLED" });
	cancellation.cancel();
	assert.deepEqual(released, []);
	issued.resolve("synthetic-late-credential");
	await rejected;
	assert.deepEqual(released, ["synthetic-late-credential"]);
});

test("browser shutdown settles before the hosted desktop closes and preserves the primary receipt error", async () => {
	const browser = Promise.withResolvers<void>();
	const calls: string[] = [];
	const receipt = { error: "PRIMARY_FAILURE", desktopCleanupFailed: false };
	const closed = closeAcceptanceBrowsers(
		[
			{
				close: async () => {
					await browser.promise;
					calls.push("browser settled");
				},
			},
			{
				close: async () => {
					throw new Error("synthetic browser failure");
				},
			},
		],
		{
			close: async () => {
				calls.push("desktop");
				throw new Error("synthetic desktop failure");
			},
		},
		receipt,
	);
	assert.deepEqual(calls, []);
	browser.resolve();
	await closed;
	assert.deepEqual(calls, ["browser settled", "desktop"]);
	assert.deepEqual(receipt, {
		error: "PRIMARY_FAILURE",
		desktopCleanupFailed: true,
	});
});

test("release revokes before stopping Agents and removes private receipt identities on failure", async () => {
	const order: string[] = [];
	const receipt: {
		templates: Record<string, { agentId?: string }>;
		apiCredentialRevoked?: boolean;
		error?: string;
	} = {
		templates: { fixture: { agentId: "synthetic-private-agent" } },
	};
	await assert.rejects(
		releaseAcceptanceResources({
			receipt,
			revoke: async () => {
				order.push("revoke");
				return false;
			},
			stop: async () => {
				order.push("stop");
				return [{ agent: "fixture", pending: "creating" }];
			},
		}),
		{ message: "ACCEPTANCE_CREDENTIAL_REVOCATION_FAILED" },
	);
	assert.deepEqual(order, ["revoke", "stop"]);
	assert.equal(receipt.apiCredentialRevoked, false);
	assert.equal(receipt.error, "ACCEPTANCE_AGENT_CLEANUP_PENDING");
	assert.deepEqual(receipt.templates, { fixture: {} });
});

test("a cancelled acceptance does not start credential issuance", async () => {
	const cancellation = acceptanceCancellation();
	const actions: string[] = [];
	cancellation.cancel();
	await assert.rejects(
		withAcceptanceCredential({
			cancellation,
			issue: async () => {
				actions.push("issue");
				return "fixture";
			},
			exercise: async () => {
				actions.push("exercise");
			},
			release: async () => {
				actions.push("release");
			},
		}),
		{ message: "ACCEPTANCE_CANCELLED" },
	);
	assert.deepEqual(actions, []);
});

test("credential revocation remains the primary error if Agent cleanup also fails", async () => {
	for (const revoke of [
		async () => false,
		async () => {
			throw new Error("SYNTHETIC_PRIVATE_REVOCATION");
		},
	]) {
		const receipt: {
			templates: Record<string, { agentId?: string }>;
			error?: string;
		} = { templates: { fixture: { agentId: "synthetic-private-agent" } } };
		await assert.rejects(
			releaseAcceptanceResources({
				receipt,
				revoke,
				stop: async () => {
					throw new Error("SYNTHETIC_PRIVATE_CLEANUP");
				},
			}),
			{ message: "ACCEPTANCE_CREDENTIAL_REVOCATION_FAILED" },
		);
		assert.equal(receipt.error, "ACCEPTANCE_AGENT_CLEANUP_FAILED");
		assert.deepEqual(receipt.templates, { fixture: {} });
	}
	const receipt = { templates: {} };
	await assert.rejects(
		releaseAcceptanceResources({
			receipt,
			revoke: async () => true,
			stop: async () => {
				throw new Error("SYNTHETIC_PRIVATE_CLEANUP");
			},
		}),
		{ message: "ACCEPTANCE_AGENT_CLEANUP_FAILED" },
	);
});
