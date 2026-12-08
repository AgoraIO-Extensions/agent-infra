import assert from "node:assert/strict";
import {
	closeSync,
	mkdtempSync,
	openSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { handle, linesBackward } from "../scripts/dev-agents/hook.mjs";

// #5425: the Stop hook reads the transcript back to the start of the turn
// that is stopping, however far back that is.

const ACTIVE = "11111111-1111-4111-8111-111111111111";
const REMINDER = /没有登记由用户处理的人工事项/;
const MIB = 1024 * 1024;

const line = (type, payload) => JSON.stringify({ type, payload });
const started = (turn) =>
	line("event_msg", { type: "task_started", turn_id: turn });
const asked = line("response_item", {
	type: "function_call",
	name: "request_user_input_async",
	arguments: '{"questions":[{"title":"是否确认退场两个原验证 Pod？"}]}',
});

const HEADER = 2048;

// A transcript of a fixed-size header and then `mib` tool output lines of
// about 1 MiB each, written during the turn. setHeader() rewrites the header
// in place, so the bulk is written once.
function bulkTranscript(path, mib) {
	const fd = openSync(path, "w");
	try {
		writeSync(fd, `${" ".repeat(HEADER - 1)}\n`);
		const output = `${line("response_item", {
			type: "function_call_output",
			output: "o".repeat(MIB - 100),
		})}\n`;
		for (let index = 0; index < mib; index += 1) writeSync(fd, output);
	} finally {
		closeSync(fd);
	}
	return (lines) => {
		const text = Buffer.from(lines.join("\n"));
		assert.ok(text.length < HEADER);
		const fd = openSync(path, "r+");
		try {
			// Padded in bytes: the lines hold multi-byte text.
			writeSync(
				fd,
				Buffer.concat([text, Buffer.alloc(HEADER - 1 - text.length, " ")]),
				0,
			);
		} finally {
			closeSync(fd);
		}
	};
}

test("the Stop hook reads more than 256 MiB back to the turn's start", async () => {
	const dir = mkdtempSync(join(tmpdir(), "dev-agents-stop-scan-"));
	try {
		writeFileSync(
			join(dir, "owners.json"),
			JSON.stringify({ 4539: { session: ACTIVE } }),
		);
		const transcript = join(dir, "rollout.jsonl");
		const stop = async () =>
			(
				await handle(
					{
						hook_event_name: "Stop",
						stop_hook_active: false,
						session_id: ACTIVE,
						cwd: process.cwd(),
						last_assistant_message: "等你确认后继续。",
						turn_id: "turn-2",
						transcript_path: transcript,
					},
					{ dir, rules: () => "" },
				)
			)?.reason ?? "";
		const setHeader = bulkTranscript(transcript, 257);
		// Not asked this turn, 257 MiB written since it started: reminded.
		setHeader([started("turn-1"), started("turn-2")]);
		assert.match(await stop(), REMINDER);
		// Asked only in the earlier turn: still reminded.
		setHeader([started("turn-1"), asked, started("turn-2")]);
		assert.match(await stop(), REMINDER);
		// Asked this turn, 257 MiB before the end: not reminded.
		setHeader([started("turn-1"), started("turn-2"), asked]);
		assert.equal(await stop(), "");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the backward scan keeps lines whole across chunks and skips overlong ones", () => {
	const dir = mkdtempSync(join(tmpdir(), "dev-agents-stop-scan-"));
	try {
		const path = join(dir, "lines.jsonl");
		// Multi-byte text cut by chunk boundaries, an empty line, a line far
		// longer than the limit, and no newline at the end.
		const lines = ["第一行", "", "x".repeat(50), "短", "末尾的行"];
		writeFileSync(path, lines.join("\n"));
		assert.deepEqual(
			[...linesBackward(path, { chunk: 3, maxLine: 20 })],
			["末尾的行", "短", null, "", "第一行"],
		);
		assert.deepEqual(
			[...linesBackward(path, { chunk: 1024, maxLine: 1024 })],
			[...lines].reverse(),
		);
		writeFileSync(path, "");
		assert.deepEqual([...linesBackward(path)], []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
