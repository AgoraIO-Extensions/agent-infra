import assert from "node:assert/strict";
import { type StdioOptions, spawnSync } from "node:child_process";
import {
	closeSync,
	fchmodSync,
	linkSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

const moduleUrl = new URL(
	"../deploy/ack/preview-preflight-diagnostics.ts",
	import.meta.url,
);
const canary = "SYNTHETIC_PRIVATE_PREFLIGHT_TEXT";
const base = { kind: "template-preflight-attempt", template: "codex" };
const runnerFailure = {
	status: "failed",
	code: "TEMPLATE_REAL_MODEL_PREFLIGHT_FAILED",
	stage: "actual-runtime-events",
	lastHttpStatus: 503,
	lastProtocolCode: "RUNTIME_REQUEST_INVALID",
	privateMessage: canary,
};
const output = `${JSON.stringify(runnerFailure)}\nACK_TEMPLATE_PREFLIGHT_FAILED\n`;

function commandLog(t: TestContext, mode = 0o600) {
	const directory = mkdtempSync(
		join(realpathSync(tmpdir()), "ack-preview-preflight-test-"),
	);
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const file = join(directory, "command.log");
	const fd = openSync(file, "wx", 0o600);
	t.after(() => closeSync(fd));
	// Exercise the requested permissions regardless of the test runner's umask.
	fchmodSync(fd, mode);
	return { directory, file, fd };
}

function probe(file: string, stdio: StdioOptions, script: string) {
	return spawnSync(
		process.execPath,
		[
			"--input-type=module",
			"--eval",
			`
		import { spawnSync } from "node:child_process";
		import { startPreviewAttempt } from ${JSON.stringify(moduleUrl.href)};
		${script}
	`,
		],
		{ stdio, env: { AGENT_INFRA_PREVIEW_LOG_FILE: file } },
	);
}

function assertElapsed(value: unknown) {
	assert.ok(
		typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
	);
}

test("records separate failed and signalled attempts from the private preview command", (t) => {
	const { file, fd } = commandLog(t);
	writeFileSync(fd, "before\n");
	const child = probe(
		file,
		["ignore", fd, fd],
		`
		for (const attempt of [1, 2]) {
			const finish = startPreviewAttempt(process.env.AGENT_INFRA_PREVIEW_LOG_FILE, "codex", attempt);
			const result = spawnSync(process.execPath, ["-e", attempt === 1
				? 'process.stdout.write(' + ${JSON.stringify(JSON.stringify(output))} + '); process.exitCode = 2'
				: 'process.stdout.write(' + ${JSON.stringify(JSON.stringify(output))} + '); process.kill(process.pid, "SIGTERM")']);
			finish(result, result.stdout);
		}
	`,
	);
	assert.ifError(child.error);
	assert.equal(child.status, 0);
	writeFileSync(fd, "after\n");
	const log = readFileSync(file, "utf8");
	assert.ok(!log.includes(canary));
	const [before, ...lines] = log.trimEnd().split("\n");
	assert.equal(before, "before");
	assert.equal(lines.pop(), "after");
	assert.equal(lines.length, 4);
	for (const [index, status] of ["failed", "interrupted"].entries()) {
		const attempt = index + 1;
		const started = lines[index * 2];
		const ended = lines[index * 2 + 1];
		assert.ok(started && ended);
		assert.deepEqual(JSON.parse(started), {
			...base,
			attempt,
			status: "started",
		});
		const { elapsedMs, ...record } = JSON.parse(ended);
		assertElapsed(elapsedMs);
		assert.deepEqual(record, {
			...base,
			attempt,
			status,
			code: "ACK_TEMPLATE_PREFLIGHT_FAILED",
			runnerCode: "TEMPLATE_REAL_MODEL_PREFLIGHT_FAILED",
			stage: "actual-runtime-events",
			lastHttpStatus: 503,
			lastProtocolCode: "RUNTIME_REQUEST_INVALID",
		});
	}
});

test("keeps malformed and truncated output private while preserving complete allowlisted records", (t) => {
	const { file, fd } = commandLog(t);
	const child = probe(
		file,
		["ignore", fd, fd],
		`
		const finish = startPreviewAttempt(process.env.AGENT_INFRA_PREVIEW_LOG_FILE, "codex", 1);
		const partial = '{"stage":"grant-host-clock"}\\n';
		const complete = [
			'{"stage":' + ${JSON.stringify(canary)},
			JSON.stringify({ stage: ${JSON.stringify(canary)}, status: "failed", code: "TEMPLATE_REAL_MODEL_PREFLIGHT_FAILED",
				lastHttpStatus: 600, lastProtocolCode: ${JSON.stringify(canary)} }),
			JSON.stringify({ eventType: "operation", kind: "model", phase: "unknown", failureCode: "interrupted",
				durationMs: 540, private: ${JSON.stringify(canary)} }),
			JSON.stringify({ eventType: "operation", kind: "model", phase: "unknown", failureCode: ${JSON.stringify(canary)},
				durationMs: -1 }),
			JSON.stringify({ runtimeStatus: "unknown", completedStatus: "cancelled" }),
			JSON.stringify({ eventType: "error", code: "RUNTIME_DEPENDENCY_UNAVAILABLE" }),
			${JSON.stringify(canary)},
		].join("\\n");
		const tail = partial + "x".repeat(64 * 1024 - partial.length - complete.length - 1) + "\\n" + complete;
		finish({ status: 1 }, Buffer.from(${JSON.stringify(canary)} + tail));
	`,
	);
	assert.ifError(child.error);
	assert.equal(child.status, 0);
	const log = readFileSync(file, "utf8");
	assert.ok(!log.includes(canary));
	const [, ended] = log
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line));
	const { elapsedMs, ...record } = ended;
	assertElapsed(elapsedMs);
	assert.deepEqual(record, {
		...base,
		attempt: 1,
		status: "failed",
		code: "ACK_TEMPLATE_PREFLIGHT_FAILED",
		runnerCode: "TEMPLATE_REAL_MODEL_PREFLIGHT_FAILED",
		modelPhase: "unknown",
		failureCode: "interrupted",
		durationMs: 540,
		runtimeStatus: "unknown",
		completedStatus: "cancelled",
		eventCode: "RUNTIME_DEPENDENCY_UNAVAILABLE",
	});
});

test("writes only to matching private command descriptors", (t) => {
	const { directory, file, fd } = commandLog(t);
	const publicLog = commandLog(t, 0o644);
	const symlink = join(directory, "linked-command.log");
	symlinkSync(file, symlink);
	const script = `
		const finish = startPreviewAttempt(process.env.AGENT_INFRA_PREVIEW_LOG_FILE, "codex", 1);
		finish?.({ status: 1 }, Buffer.from(${JSON.stringify(output)}));
	`;
	for (const [path, stdio] of [
		[file, ["ignore", "pipe", "pipe"]],
		[file, ["ignore", fd, "pipe"]],
		[symlink, ["ignore", fd, fd]],
		[publicLog.file, ["ignore", publicLog.fd, publicLog.fd]],
	] satisfies [string, StdioOptions][]) {
		const child = probe(path, stdio, script);
		assert.ifError(child.error);
		assert.equal(child.status, 0);
		assert.equal(child.stdout?.length ?? 0, 0);
		assert.equal(child.stderr?.length ?? 0, 0);
	}
	const hardlink = join(directory, "second-command.log");
	linkSync(file, hardlink);
	assert.equal(probe(file, ["ignore", fd, fd], script).status, 0);
	assert.equal(readFileSync(file, "utf8"), "");
	assert.equal(readFileSync(publicLog.file, "utf8"), "");
});

test("rechecks the private command log before writing a terminal record", (t) => {
	const { directory, file, fd } = commandLog(t);
	const previous = join(directory, "previous.log");
	const child = probe(
		file,
		["ignore", fd, fd],
		`
		import { renameSync, writeFileSync } from "node:fs";
		const file = process.env.AGENT_INFRA_PREVIEW_LOG_FILE;
		const finish = startPreviewAttempt(file, "codex", 1);
		renameSync(file, ${JSON.stringify(previous)});
		writeFileSync(file, "", { mode: 0o600 });
		finish({ status: 0 }, Buffer.from(""));
	`,
	);
	assert.ifError(child.error);
	assert.equal(child.status, 0);
	assert.deepEqual(JSON.parse(readFileSync(previous, "utf8")), {
		...base,
		attempt: 1,
		status: "started",
	});
	assert.equal(readFileSync(file, "utf8"), "");
});

test("an inherited preview log variable alone leaves production output unchanged", (t) => {
	const { file, fd } = commandLog(t);
	const progress = "codex attempt 1: failed (FIXTURE_FAILURE) in 1s\n";
	const child = probe(
		file,
		["ignore", fd, fd],
		`
		const finish = startPreviewAttempt(undefined, "codex", 1);
		finish?.({ status: 1 }, Buffer.from(${JSON.stringify(output)}));
		process.stdout.write(${JSON.stringify(progress)});
	`,
	);
	assert.ifError(child.error);
	assert.equal(child.status, 0);
	assert.equal(readFileSync(file, "utf8"), progress);
});

test("records a passing attempt with its checkpoint and omits the failure code", (t) => {
	const { file, fd } = commandLog(t);
	const child = probe(
		file,
		["ignore", fd, fd],
		`
		const finish = startPreviewAttempt(process.env.AGENT_INFRA_PREVIEW_LOG_FILE, "claude", 3);
		finish({ status: 0 }, Buffer.from('{"stage":"reply-check","reply":' + ${JSON.stringify(JSON.stringify(canary))} + '}\\n'));
	`,
	);
	assert.ifError(child.error);
	assert.equal(child.status, 0);
	const log = readFileSync(file, "utf8");
	assert.ok(!log.includes(canary));
	const [started, ended] = log
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.deepEqual(started, {
		...base,
		template: "claude",
		attempt: 3,
		status: "started",
	});
	const { elapsedMs, ...record } = ended;
	assertElapsed(elapsedMs);
	assert.deepEqual(record, {
		...base,
		template: "claude",
		attempt: 3,
		status: "passed",
		checkpoint: "reply-check",
	});
});
