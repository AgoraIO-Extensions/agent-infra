import assert from "node:assert/strict";
import { readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export async function readCodexProductClientVersion(runtimeEntry) {
	const require = createRequire(await realpath(runtimeEntry));
	const client = dirname(dirname(require.resolve("@getpaseo/client")));
	return JSON.parse(await readFile(join(client, "package.json"), "utf8"))
		.version;
}

export function assertCodexProductSkillRequest(body, parameter) {
	assert.equal(body.tool_choice, "none");
	assert.ok(
		body.input?.some(
			({ role, content }) =>
				role === "user" &&
				content?.some(
					({ text }) =>
						typeof text === "string" && text.split(/\s+/u).includes(parameter),
				),
		),
	);
}

export async function readCodexProductReceipts(
	driver,
	nativeSessionRef,
	skill,
	compact,
) {
	const records = [];
	for (const [command, receiptStatus] of [
		[skill, "running"],
		[compact, "completed"],
	]) {
		const original = await driver.lookupOperation(command);
		assert.equal(original.state, "found");
		assert.equal(original.record.nativeSessionRef, nativeSessionRef);
		assert.equal(original.record.kind, command.kind);
		assert.equal(original.record.operationId, command.operationId);
		assert.equal(original.record.agentId, command.agentId);
		assert.equal(original.record.conversationId, command.conversationId);
		assert.equal(original.record.sessionGeneration, command.sessionGeneration);
		assert.deepEqual(original.record.result, {
			outcome: "accepted",
			status: receiptStatus,
		});
		assert.equal(
			await driver.getStatus(nativeSessionRef, command.executionId),
			"completed",
		);
		records.push(original.record);
	}
	return records;
}
