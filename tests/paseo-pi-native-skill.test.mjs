import assert from "node:assert/strict";
import { test } from "node:test";
import { guardPiNativeSkills } from "../deploy/runtime/paseo/stdio/pi-native-skill.mts";

const entryPath = "/opt/agent-infra-paseo-skills/connection-result/SKILL.md";
const name = "skill:connection-result";
const selection = {
	name,
	entryPath,
	nativeSessionId: "native-session",
	parameter: "format=bullets",
};
const approved = { name, source: "skill", sourceInfo: { path: entryPath } };
const ordinary = { name: "autocompact", source: "builtin" };

function fixture({
	rows = [approved, ordinary],
	sessionId = selection.nativeSessionId,
	ack = { requestId: "native-prompt" },
} = {}) {
	const submitted = [];
	const accepted = [];
	let revoked = false;
	let consumed = false;
	const native = {
		getCommands: async () => rows,
		getState: async () => ({ sessionId, pendingMessageCount: 0 }),
		prompt: async (message, images) => {
			submitted.push({ message, images });
			return ack;
		},
	};
	const permit = {
		selection,
		assertCurrent() {
			if (revoked) throw new Error("revoked");
		},
		submit() {
			if (revoked || consumed) throw new Error("revoked or used");
			consumed = true;
		},
		accepted: (result) => accepted.push(result),
	};
	return {
		native,
		permit,
		submitted,
		accepted,
		revoke: () => {
			revoked = true;
		},
	};
}

test("an unconfigured candidate hides native Skills and rejects their raw invocation", async () => {
	const { native, submitted } = fixture();
	guardPiNativeSkills(native);
	assert.deepEqual(await native.getCommands(), [ordinary]);
	await assert.rejects(
		native.prompt(`/${name} format=bullets`),
		/SKILL_UNPROVEN/,
	);
	assert.deepEqual(submitted, []);
	await native.prompt("ordinary input");
	assert.equal(submitted[0].message, "ordinary input");
});

test("a selected Skill requires the actual Pi path, original Session, parameter and native ACK", async () => {
	const { native, permit, submitted, accepted } = fixture();
	guardPiNativeSkills(native, selection, () => permit);
	assert.deepEqual(await native.getCommands(), [approved, ordinary]);
	const text = `/${name} format=bullets`;
	await assert.rejects(native.prompt("A downgraded prompt"), /SKILL_UNPROVEN/);
	assert.equal((await native.prompt(text)).requestId, "native-prompt");
	assert.deepEqual(accepted, [
		{ nativeSessionId: "native-session", requestId: "native-prompt" },
	]);
	await assert.rejects(native.prompt(text), /revoked or used/);
	assert.equal(submitted.length, 1);
});

test("duplicate and substituted definitions, empty catalogs and another Session cannot invoke a Skill", async () => {
	const other = {
		...approved,
		sourceInfo: { path: "/workspace/foreign/SKILL.md" },
	};
	for (const options of [
		{ rows: [approved, other] },
		{ rows: [other] },
		{ rows: [] },
		{ sessionId: "foreign" },
	]) {
		const { native, permit, submitted, accepted } = fixture(options);
		guardPiNativeSkills(native, selection, () => permit);
		await assert.rejects(
			native.prompt(`/${name} format=bullets`),
			/SKILL_UNPROVEN/,
		);
		assert.equal(submitted.length, 0);
		assert.equal(accepted.length, 0);
	}
});

test("Pi cannot submit a different parameter or settle without this request's ACK", async () => {
	const { native, permit, submitted, accepted } = fixture({
		ack: { agentInvoked: false },
	});
	guardPiNativeSkills(native, selection, () => permit);
	await assert.rejects(
		native.prompt(`/${name} format=brief`),
		/SKILL_UNPROVEN/,
	);
	assert.equal(submitted.length, 0);
	await assert.rejects(
		native.prompt(`/${name} format=bullets`),
		/SKILL_UNPROVEN/,
	);
	assert.equal(submitted.length, 1);
	assert.equal(accepted.length, 0);
});
