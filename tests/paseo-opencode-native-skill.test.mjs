import assert from "node:assert/strict";
import { test } from "node:test";
import { openCodeNativeSkills } from "../deploy/runtime/paseo/stdio/opencode-native-skill.mts";

const source = {
	name: "connection-result",
	entryPath: "/opt/agent-infra-paseo-skills/connection-result/SKILL.md",
};
const workspace = "/original-workspace";
const origin = "http://127.0.0.1:12210";
const nativeSessionId = "ses_original";
const input = {
	command: source.name,
	arguments: "format=brief",
	messageID: "msg_new",
};

function fixture({ skills, commands, parentID } = {}) {
	const receipts = [];
	const submitted = [];
	const witness = openCodeNativeSkills(source, (event) => receipts.push(event));
	const ownedFetch = async (request, before) => {
		const url = new URL(request.url);
		assert.equal(url.origin, origin);
		if (url.pathname === "/skill" || url.pathname === "/command") {
			assert.equal(url.searchParams.get("directory"), workspace);
			return Response.json(
				url.pathname === "/skill"
					? (skills ?? [{ name: source.name, location: source.entryPath }])
					: (commands ?? [{ name: source.name, source: "skill" }]),
			);
		}
		before?.();
		submitted.push(await request.json());
		return Response.json({
			info: {
				parentID: parentID ?? input.messageID,
				sessionID: nativeSessionId,
			},
		});
	};
	const send = (body = input, session = nativeSessionId) =>
		witness.request(
			new Request(`${origin}/session/${session}/command`, {
				method: "POST",
				body: JSON.stringify(body),
			}),
			workspace,
			ownedFetch,
		);
	const arm = (expiresAt = Date.now() + 10_000) =>
		witness.arm({
			token: "operation-token",
			nativeSessionId,
			parameter: "format=brief",
			expiresAt,
		});
	const list = async () =>
		(
			await witness.request(
				new Request(`${origin}/command?directory=${workspace}`),
				workspace,
				ownedFetch,
			)
		).json();
	const downgrade = () =>
		witness.request(
			new Request(`${origin}/session/${nativeSessionId}/prompt_async`, {
				method: "POST",
				body: JSON.stringify({ text: "downgraded prompt" }),
			}),
			workspace,
			ownedFetch,
		);
	return { list, send, arm, downgrade, receipts, submitted };
}

test("binds OpenCode native Skill acceptance to one directory, session, parameter and message", async () => {
	const { send, arm, downgrade, receipts, submitted } = fixture();
	await assert.rejects(send(), /CANDIDATE_UNAVAILABLE/);
	arm();
	await assert.rejects(downgrade(), /CANDIDATE_UNAVAILABLE/);
	await assert.rejects(
		send({ ...input, arguments: "format=bullets" }),
		/CANDIDATE_UNAVAILABLE/,
	);
	await assert.rejects(send(input, "ses_foreign"), /CANDIDATE_UNAVAILABLE/);
	assert.deepEqual(submitted, []);
	await send();
	await assert.rejects(send(), /CANDIDATE_UNAVAILABLE/);
	assert.deepEqual(submitted, [input]);
	assert.deepEqual(receipts, [
		{ type: "opencode-skill-armed", token: "operation-token" },
		{ type: "opencode-skill-sent", token: "operation-token" },
		{
			type: "opencode-skill-accepted",
			token: "operation-token",
			nativeSessionId,
			requestId: input.messageID,
		},
	]);
});

test("expiry, substituted paths and same-name commands reject before native send", async () => {
	for (const options of [
		{ skills: [{ name: source.name, location: "/other/SKILL.md" }] },
		{
			skills: [
				{ name: source.name, location: source.entryPath },
				{ name: source.name, location: "/other/SKILL.md" },
			],
		},
		{ commands: [{ name: source.name, source: "command" }] },
	]) {
		const { send, arm, submitted } = fixture(options);
		arm();
		await assert.rejects(send(), /CANDIDATE_UNAVAILABLE/);
		assert.equal(submitted.length, 0);
	}
	const expired = fixture();
	expired.arm(Date.now() - 1);
	await assert.rejects(expired.send(), /CANDIDATE_UNAVAILABLE/);
	assert.deepEqual(expired.submitted, []);
});

test("a prior OpenCode parent message cannot complete this invocation or authorize retry", async () => {
	const { send, arm, receipts, submitted } = fixture({ parentID: "msg_old" });
	arm();
	await assert.rejects(send(), /CANDIDATE_UNAVAILABLE/);
	await assert.rejects(send(), /CANDIDATE_UNAVAILABLE/);
	assert.equal(submitted.length, 1);
	assert.equal(
		receipts.some(({ type }) => type === "opencode-skill-accepted"),
		false,
	);
});

test("checks the original native menu and strips only unapproved Skill entries", async () => {
	const commands = [
		{ name: "review", source: "command" },
		{ name: source.name, source: "skill" },
		{ name: "ordinary-skill", source: "skill" },
	];
	assert.deepEqual(await fixture({ commands }).list(), commands.slice(0, 2));
	assert.deepEqual(
		await fixture({
			commands,
			skills: [{ name: source.name, location: "/other/SKILL.md" }],
		}).list(),
		commands.slice(0, 1),
	);
});
