import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createRecoveryReceipt } from "../.github/scripts/codex-recovery-evidence.mjs";
import { recordRecoverySnapshot } from "../packages/agent-runtime/src/codex-native-recovery-evidence.test-support.ts";

const source = "a".repeat(40);
const imageId = "sha256:" + "b".repeat(64);
const binary = JSON.parse(
	readFileSync(
		new URL(
			"../packages/agent-runtime/src/codex-release.json",
			import.meta.url,
		),
		"utf8",
	),
).artifacts.amd64.executableSha256.slice(7);
const release = "d".repeat(64);
const provenance = {
	expectedSource: source,
	actualSource: source,
	run: "515",
	attempt: "2",
	image: imageId + " linux amd64",
	hashes:
		binary +
		"  /opt/codex/bin/codex\n" +
		release +
		"  /opt/codex/share/release.json\n",
	exitCode: 1,
};
const points = ["before-close", "after-close", "before-reopen", "first-read"];
function makeSnapshot(scenario, point) {
	return {
		scenario,
		point,
		driver: {
			read: "observed",
			status: "running",
			nativeCompletion: "missing",
			phases: ["intent"],
			failureCodes: [],
		},
		nativeHistory: { read: "missing", status: "missing" },
		provider: [],
		providerRequests: 0,
		closeResult: point === "before-close" ? "not-run" : "returned",
		firstRead: point === "first-read" ? "cancelled" : "not-read",
	};
}

test("native recovery archives bind both cases to the source, run, attempt and binary", () => {
	const snapshots = ["close", "crash"].flatMap((scenario) =>
		points.map((point) => makeSnapshot(scenario, point)),
	);
	const raw = snapshots.map((snapshot) => JSON.stringify(snapshot)).join("\n");
	const passed = createRecoveryReceipt({ ...provenance, exitCode: 0, raw });
	assert.equal(passed.result, "passed");
	assert.equal(passed.sourceMatched, true);
	assert.equal(passed.source, source);
	assert.equal(passed.run, "515");
	assert.equal(passed.attempt, "2");
	assert.deepEqual(passed.native, {
		imageId,
		platform: "linux/amd64",
		binarySha256: binary,
		releaseSha256: release,
	});
	assert.deepEqual(passed.evidence, { state: "complete", snapshots });
	const failed = createRecoveryReceipt({ ...provenance, raw });
	assert.equal(failed.result, "failed");
	assert.deepEqual(failed.evidence, passed.evidence);
});

test("missing, partial, malformed and wrong-source recovery data are distinguished", () => {
	const snapshot = makeSnapshot("crash", "before-close");
	const raw = JSON.stringify(snapshot);
	assert.equal(
		createRecoveryReceipt({ ...provenance, raw: "" }).evidence.state,
		"missing",
	);
	assert.equal(
		createRecoveryReceipt({ ...provenance, raw }).evidence.state,
		"partial",
	);
	const outOfOrder = JSON.stringify(makeSnapshot("crash", "first-read"));
	for (const invalid of [
		outOfOrder,
		raw + "\n" + raw,
		JSON.stringify({ ...snapshot, prompt: "private-payload" }),
		"{",
	]) {
		const receipt = createRecoveryReceipt({
			...provenance,
			raw: invalid,
			exitCode: 0,
		});
		assert.equal(receipt.result, "failed");
		assert.deepEqual(receipt.evidence, { state: "invalid", snapshots: [] });
		assert.doesNotMatch(JSON.stringify(receipt), /private-payload/);
	}
	const wrongSource = createRecoveryReceipt({
		...provenance,
		raw,
		actualSource: "e".repeat(40),
	});
	assert.equal(wrongSource.sourceMatched, false);
	assert.equal(wrongSource.native, null);
	assert.deepEqual(wrongSource.evidence, { state: "unbound", snapshots: [] });
	const missingBinary = createRecoveryReceipt({
		...provenance,
		raw,
		hashes: "",
	});
	assert.equal(missingBinary.sourceMatched, true);
	assert.equal(missingBinary.native, null);
	assert.deepEqual(missingBinary.evidence, { state: "unbound", snapshots: [] });
	const wrongBinary = createRecoveryReceipt({
		...provenance,
		raw,
		hashes: provenance.hashes.replace(binary, "e".repeat(64)),
	});
	assert.equal(wrongBinary.native, null);
	assert.deepEqual(wrongBinary.evidence, { state: "unbound", snapshots: [] });
});

test("passive snapshots distinguish a failed seed, closing transport, and first reopen", (t) => {
	const directory = mkdtempSync(join(tmpdir(), "native-recovery-evidence-"));
	const output = join(directory, "snapshots.jsonl");
	const previous = process.env.AGENT_INFRA_CODEX_RECOVERY_EVIDENCE;
	process.env.AGENT_INFRA_CODEX_RECOVERY_EVIDENCE = output;
	t.after(() => {
		if (previous === undefined)
			delete process.env.AGENT_INFRA_CODEX_RECOVERY_EVIDENCE;
		else process.env.AGENT_INFRA_CODEX_RECOVERY_EVIDENCE = previous;
		rmSync(directory, { recursive: true, force: true });
	});
	const home = join(directory, "home");
	const path = join(directory, "driver.json");
	mkdirSync(home);
	const threadId = "private-thread";
	const turnId = "private-turn";
	const executionId = "private-execution";
	const rollout = join(home, "rollout.jsonl");
	const event = (type, payload = {}) => ({
		type: "event_msg",
		payload: { type, turn_id: turnId, ...payload },
	});
	const rows = [
		{ type: "session_meta", payload: { id: threadId } },
		event("task_started"),
	];
	const writeRollout = () =>
		writeFileSync(
			rollout,
			rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
		);
	const writeDriver = (status, ...operations) =>
		writeFileSync(
			path,
			JSON.stringify({
				sessions: {
					"private-session": {
						threadId,
						executions: {
							[executionId]: {
								nativeTurnId: turnId,
								status,
								prompt: "private-payload",
							},
						},
						journals: {
							[turnId]: {
								events: operations.map(([phase, failureCode]) => ({
									type: "operation",
									payload: {
										phase,
										failureCode,
										credential: "private-credential",
									},
								})),
							},
						},
					},
				},
			}),
		);
	const provider = [{ phase: "request", requestOrdinal: 1 }];
	const capture = (
		scenario,
		point,
		closeResult = "not-run",
		firstRead = undefined,
	) =>
		recordRecoverySnapshot({
			path,
			home,
			executionId,
			scenario,
			point,
			closeResult,
			firstRead,
			provider,
			providerRequests: 1,
		});
	rows.push(
		event("task_complete", { error: { message: "private-provider-error" } }),
	);
	writeRollout();
	writeDriver("failed", ["failed", "request_rejected"]);
	capture("close", "before-close");

	rows.pop();
	writeRollout();
	writeDriver("running", ["started"]);
	capture("crash", "before-close");
	provider.push({ phase: "response-close", requestOrdinal: 1 });
	writeDriver(
		"running",
		["completed"],
		["unknown", "response_incomplete"],
		["unknown", "recovery_unconfirmed"],
		["private-unknown-phase", "private-unknown-failure"],
	);
	capture("crash", "after-close", "returned");
	rows.push(
		event("turn_aborted", { turn_id: "private-unrelated-turn" }),
		event("turn_aborted"),
	);
	writeRollout();
	capture("crash", "before-reopen", "returned");
	writeDriver("failed", ["failed", "response_incomplete"]);
	capture("crash", "first-read", "returned", "failed");

	const raw = readFileSync(output, "utf8");
	assert.doesNotMatch(raw, /private-|rollout.jsonl|driver.json/);
	const { evidence } = createRecoveryReceipt({ ...provenance, raw });
	assert.equal(evidence.state, "partial");
	const [failedBeforeClose, beforeClose, afterClose, beforeReopen, firstRead] =
		evidence.snapshots;
	assert.equal(failedBeforeClose.driver.status, "failed");
	assert.equal(failedBeforeClose.nativeHistory.status, "failed");
	assert.equal(beforeClose.nativeHistory.status, "running");
	assert.deepEqual(afterClose.driver.phases, [
		"completed",
		"unknown",
		"unknown",
		"other",
	]);
	assert.deepEqual(afterClose.driver.failureCodes, [
		"response_incomplete",
		"recovery_unconfirmed",
		"other",
	]);
	assert.deepEqual(
		afterClose.provider.map(({ phase }) => phase),
		["request", "response-close"],
	);
	assert.equal(beforeReopen.nativeHistory.status, "cancelled");
	assert.equal(firstRead.firstRead, "failed");
});

test("the CI collector writes a redacted archive before reporting test failure", (t) => {
	const directory = mkdtempSync(join(tmpdir(), "recovery-archive-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	writeFileSync(join(directory, "native.sha256"), provenance.hashes);
	writeFileSync(
		join(directory, "snapshots.jsonl"),
		JSON.stringify(makeSnapshot("crash", "before-close")),
	);
	const cli = fileURLToPath(
		new URL("../.github/scripts/codex-recovery-evidence.mjs", import.meta.url),
	);
	const run = spawnSync(process.execPath, [cli, directory, directory], {
		env: {
			...process.env,
			SOURCE_COMMIT: source,
			RECOVERY_SOURCE: source,
			GITHUB_RUN_ID: provenance.run,
			GITHUB_RUN_ATTEMPT: provenance.attempt,
			RECOVERY_EXIT: "1",
			RECOVERY_IMAGE: provenance.image,
		},
		encoding: "utf8",
	});
	assert.ifError(run.error);
	assert.equal(run.status, 1, run.stderr);
	const receipt = JSON.parse(
		readFileSync(join(directory, "recovery.json"), "utf8"),
	);
	assert.equal(receipt.result, "failed");
	assert.equal(receipt.exitCode, 1);
	assert.equal(receipt.evidence.state, "partial");
	assert.equal(receipt.evidence.snapshots.length, 1);
});
