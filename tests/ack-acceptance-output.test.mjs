import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runAcceptanceOutput } from "../deploy/ack/acceptance-output.ts";

const instant = "2026-12-20T12:40:30.215Z";
const stamp = "20261220T124030Z";
const origin = "https://accept.invalid";
const templates = ["codex", "claude", "opencode", "pi"];

test("stdout failure reports a fixed error while preserving the published receipt", async (t) => {
	const { options, file } = fixture(t);
	const receipt = finalReceipt("p1");
	await assert.rejects(
		runAcceptanceOutput({
			...options,
			execute: async () => receipt,
			writeStdout: async () => {
				throw new Error("synthetic-private stdout path");
			},
		}),
		/^(?:Error: )?ACCEPTANCE_OUTPUT_STDOUT_FAILED$/,
	);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), receipt);
});

function finalReceipt(env, mode = "normal") {
	const passed = ["normal", "stop"].includes(mode);
	const result = {
		schemaVersion: 1,
		kind: "agent-infra-acceptance",
		env,
		origin,
		startedAt: instant,
		subjectCount: 1,
		primarySubjectVerified: true,
		humanOwnerVerified: mode !== "feature",
		templates: {},
	};
	if (["stop", "pending"].includes(mode)) {
		result.stoppedAgents = [{ status: mode === "stop" ? 202 : 409 }];
	} else {
		result.readiness = Object.fromEntries(templates.map((id) => [id, "ready"]));
		result.templates = Object.fromEntries(
			templates.map((id) => [
				id,
				{
					passed: true,
					...(mode === "browser" && { browser: { passed: id !== "pi" } }),
				},
			]),
		);
	}
	if (mode === "feature") result.features = { files: { passed: false } };
	if (mode === "error") result.error = "ACCEPTANCE_CANCELLED";
	return { ...result, finishedAt: "2026-12-20T12:40:39.000Z", passed };
}

function fixture(t, env = "p1") {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "acceptance-output-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const messages = [];
	const stateDirectory = join(root, "private-state");
	const evidence = join(stateDirectory, "acceptance", `${env}-${stamp}`);
	const options = {
		env,
		origin,
		stateDirectory,
		now: () => Date.parse(instant),
		writeStdout: (text) => messages.push(text),
	};
	return {
		root,
		options,
		messages,
		evidence,
		file: join(evidence, "receipt.json"),
	};
}

for (const env of ["prod", "p1", "p2", "p3", "p4", "p5"]) {
	for (const mode of [
		"normal",
		"browser",
		"feature",
		"error",
		"stop",
		"pending",
	]) {
		test(`${env} ${mode} preserves the final receipt, location and exit status`, async (t) => {
			const { options, messages, evidence, file } = fixture(t, env);
			const receipt = finalReceipt(env, mode);
			const bytes = `${JSON.stringify(receipt, null, 2)}\n`;
			let calls = 0;
			const code = await runAcceptanceOutput({
				...options,
				execute: async (run) => {
					calls++;
					assert.equal(run.evidence, evidence);
					assert.equal(run.stamp, stamp);
					assert.equal(run.now(), Date.parse(instant));
					assert.equal(statSync(evidence).mode & 0o777, 0o700);
					assert.equal(existsSync(file), false);
					return receipt;
				},
			});
			assert.equal(calls, 1);
			assert.equal(code, receipt.passed ? 0 : 1);
			assert.equal(readFileSync(file, "utf8"), bytes);
			assert.equal(statSync(file).mode & 0o777, 0o600);
			assert.deepEqual(messages, [`${bytes}receipt: ${file}\n`]);
			assert.deepEqual(readdirSync(evidence), ["receipt.json"]);
		});
	}
}

test("uses the original state environment variable and the default under home", async (t) => {
	const { root, options } = fixture(t);
	const environment = process.env;
	const previous = environment.AGENT_INFRA_STATE_DIR;
	const previousHome = environment.HOME;
	t.after(() => {
		if (previous === undefined) delete environment.AGENT_INFRA_STATE_DIR;
		else environment.AGENT_INFRA_STATE_DIR = previous;
		if (previousHome === undefined) delete environment.HOME;
		else environment.HOME = previousHome;
	});
	const { stateDirectory, ...defaults } = options;
	environment.AGENT_INFRA_STATE_DIR = stateDirectory;
	environment.HOME = join(root, "other-home");
	for (const expected of [
		stateDirectory,
		join(environment.HOME, ".local", "state", "agent-infra"),
	]) {
		await runAcceptanceOutput({
			...defaults,
			execute: async ({ evidence }) => {
				assert.equal(evidence, join(expected, "acceptance", `p1-${stamp}`));
				return finalReceipt("p1");
			},
		});
		delete environment.AGENT_INFRA_STATE_DIR;
	}
});

test("rejects invalid target and same-second contention before running any other steps", async (t) => {
	const { options, file, messages } = fixture(t);
	const first = Promise.withResolvers();
	const started = Promise.withResolvers();
	await assert.rejects(
		runAcceptanceOutput({
			...options,
			env: "../private",
			execute: () => assert.fail("invalid target ran"),
		}),
		/ACCEPTANCE_OUTPUT_TARGET_INVALID/,
	);
	const running = runAcceptanceOutput({
		...options,
		execute: () => {
			started.resolve();
			return first.promise;
		},
	});
	await started.promise;
	await assert.rejects(
		runAcceptanceOutput({
			...options,
			execute: () => assert.fail("collision ran"),
		}),
		/ACCEPTANCE_OUTPUT_DIRECTORY_FAILED/,
	);
	assert.equal(existsSync(file), false);
	first.resolve(finalReceipt("p1"));
	assert.equal(await running, 0);
	const bytes = readFileSync(file, "utf8");
	await assert.rejects(
		runAcceptanceOutput({
			...options,
			execute: () => assert.fail("existing run overwritten"),
		}),
		/ACCEPTANCE_OUTPUT_DIRECTORY_FAILED/,
	);
	assert.equal(readFileSync(file, "utf8"), bytes);
	assert.equal(messages.length, 1);
});

test("waits for cancellation and cleanup, rejecting a success from a cancelled step", async (t) => {
	const { options, file, messages } = fixture(t);
	const cancelled = new AbortController();
	const settled = Promise.withResolvers();
	const beganCleanup = Promise.withResolvers();
	const run = runAcceptanceOutput({
		...options,
		signal: cancelled.signal,
		execute: async () => {
			cancelled.abort("synthetic-sensitive cancellation reason");
			beganCleanup.resolve();
			await settled.promise;
			return finalReceipt("p1");
		},
	});
	await beganCleanup.promise;
	assert.equal(existsSync(file), false);
	settled.resolve();
	await assert.rejects(run, /^(?:Error: )?ACCEPTANCE_OUTPUT_RECEIPT_INVALID$/);
	assert.deepEqual(messages, []);
	assert.equal(existsSync(file), false);
});

test("missing, mismatched, thrown or unfinished receipts publish neither details nor files", async (t) => {
	for (const [execute, expected] of [
		[async () => undefined, "RECEIPT_INVALID"],
		[async () => finalReceipt("prod"), "RECEIPT_INVALID"],
		[
			async () => ({
				...finalReceipt("p1"),
				startedAt: "2026-12-20T12:00:00.215Z",
			}),
			"RECEIPT_INVALID",
		],
		[
			async () => ({ ...finalReceipt("p1"), finishedAt: undefined }),
			"RECEIPT_INVALID",
		],
		[
			async () => {
				throw new Error("synthetic-sensitive thrown path");
			},
			"RUN_FAILED",
		],
	]) {
		const { options, file, messages } = fixture(t);
		await assert.rejects(
			runAcceptanceOutput({ ...options, execute }),
			new RegExp(`^(?:Error: )?ACCEPTANCE_OUTPUT_${expected}$`),
		);
		assert.deepEqual(messages, []);
		assert.equal(existsSync(file), false);
	}
});

test("rejects an existing receipt, symlinked output parent and displaced evidence", async (t) => {
	const preexisting = fixture(t);
	await assert.rejects(
		runAcceptanceOutput({
			...preexisting.options,
			execute: async () => {
				writeFileSync(preexisting.file, "prior evidence", { mode: 0o600 });
				return finalReceipt("p1");
			},
		}),
		/ACCEPTANCE_OUTPUT_WRITE_FAILED/,
	);
	assert.equal(readFileSync(preexisting.file, "utf8"), "prior evidence");
	assert.deepEqual(preexisting.messages, []);

	const redirected = fixture(t);
	mkdirSync(redirected.options.stateDirectory, { mode: 0o700 });
	const other = join(redirected.root, "outside");
	mkdirSync(other, { mode: 0o700 });
	symlinkSync(other, join(redirected.options.stateDirectory, "acceptance"));
	await assert.rejects(
		runAcceptanceOutput({
			...redirected.options,
			execute: () => assert.fail("redirected target ran"),
		}),
		/ACCEPTANCE_OUTPUT_DIRECTORY_FAILED/,
	);
	assert.deepEqual(readdirSync(other), []);

	const displaced = fixture(t);
	await assert.rejects(
		runAcceptanceOutput({
			...displaced.options,
			execute: async ({ evidence }) => {
				renameSync(evidence, `${evidence}-earlier`);
				mkdirSync(evidence, { mode: 0o700 });
				return finalReceipt("p1");
			},
		}),
		/ACCEPTANCE_OUTPUT_WRITE_FAILED/,
	);
	assert.deepEqual(displaced.messages, []);
	assert.deepEqual(readdirSync(displaced.evidence), []);
	assert.deepEqual(readdirSync(`${displaced.evidence}-earlier`), []);
});
