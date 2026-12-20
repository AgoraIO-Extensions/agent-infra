import assert from "node:assert/strict";
import { test } from "node:test";
import { protectClaudeNativeSkills } from "../deploy/runtime/paseo/stdio/claude-native-skill.mts";

const name = "connection-result";
const workspace = "/approved-workspace";
const project = "/approved-skill-project";
const nativeSessionId = "session-original";
const token = "selected-operation";
const parameter = "format=brief";
const requestId = "native-request";
const message = (uuid, sessionId, content, isReplay) => ({
	type: "user",
	uuid,
	session_id: sessionId,
	parent_tool_use_id: null,
	message: { role: "user", content },
	...(isReplay && { isReplay }),
});
const envelope = `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>${parameter}</command-args>`;
function fixture({ directory = [{ name }], replies = [] } = {}) {
	const sent = [];
	const events = [];
	const control = protectClaudeNativeSkills(
		name,
		workspace,
		project,
		({ prompt, options }) => ({
			supportedCommands: async () => directory,
			async *[Symbol.asyncIterator]() {
				assert.deepEqual(options.settingSources, ["project"]);
				assert.deepEqual(options.additionalDirectories, [project]);
				assert.deepEqual(options.mcpServers, {});
				for await (const frame of prompt) {
					sent.push(frame);
					yield* replies;
				}
			},
		}),
		(event) => events.push(event),
	);
	const arm = () =>
		control.arm({
			token,
			parameter,
			nativeSessionId,
			expiresAt: Date.now() + 5_000,
		});
	const read = (frame, cwd = workspace) =>
		Array.fromAsync(
			control.queryFactory({
				options: {
					cwd,
					additionalDirectories: ["/unapproved"],
					mcpServers: { unapproved: {} },
				},
				prompt: [frame],
			}),
		);
	return { sent, events, arm, read };
}

test("uses the original Claude command-replay envelope, session and input UUID", async () => {
	const forged = [
		message("prior-request", nativeSessionId, envelope, true),
		message(requestId, "session-foreign", envelope, true),
		message(
			requestId,
			nativeSessionId,
			envelope.replace(parameter, "format=bullets"),
			true,
		),
		message(requestId, nativeSessionId, envelope),
	];
	const accepted = message(requestId, nativeSessionId, envelope, true);
	const { sent, events, arm, read } = fixture({
		replies: [...forged, accepted, accepted],
	});
	arm();
	await assert.rejects(
		read(message(requestId, nativeSessionId, "A downgraded prompt")),
		/SKILL_UNPROVEN/,
	);
	await read(message(requestId, nativeSessionId, `/${name} ${parameter}`));
	assert.equal(sent.length, 1);
	assert.deepEqual(events, [
		{ type: "claude-skill-armed", token },
		{ type: "claude-skill-sent", token },
		{ type: "claude-skill-accepted", token, requestId, nativeSessionId },
	]);
});

test("unselected, substituted and duplicate Claude Skills never cross the native prompt", async () => {
	const input = message(requestId, nativeSessionId, `/${name} ${parameter}`);
	const unselected = fixture();
	await assert.rejects(unselected.read(input), /SKILL_UNPROVEN/);
	for (const directory of [[], [{ name }, { name }]]) {
		const { sent, arm, read } = fixture({ directory });
		arm();
		await assert.rejects(read(input), /SKILL_UNPROVEN/);
		assert.deepEqual(sent, []);
	}
	assert.throws(
		() => unselected.read(input, "/ordinary-workspace"),
		/SKILL_UNPROVEN/,
	);
	const ordinary = message(requestId, nativeSessionId, "A normal message");
	await unselected.read(ordinary);
	assert.deepEqual(unselected.sent, [ordinary]);
});
