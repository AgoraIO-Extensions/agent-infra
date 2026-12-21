import assert from "node:assert/strict";
import test from "node:test";
import { runCommand } from "../deploy/release/run-command.mjs";
import { safeRuntimeProbeFailure } from "../deploy/release/runtime-probe.mjs";
import {
	nativePatchBoundaryDenied,
	nativePatchToolOffered,
	nativeToolProbeOutput,
	ownedRuntimeHost,
	workspaceWriteQualification,
} from "./runtime-image-probe.mjs";
import {
	ProbeStepFailure,
	probeStep,
	runtimeProbeProgressRecord,
	safeRuntimeProbeReport,
} from "./support/runtime-probe-diagnostics.mjs";

test("native image patch proof requires the advertised custom tool and a filesystem refusal", () => {
	const tool = { type: "custom", name: "apply_patch" };
	assert.equal(
		nativePatchToolOffered({ model: "gpt-5.4", tools: [tool] }),
		true,
	);
	for (const request of [
		{ model: "synthetic-relay-model", tools: [tool] },
		{ model: "gpt-5.4" },
		{ model: "gpt-5.4", tools: [{ ...tool, type: "function" }] },
	])
		assert.equal(nativePatchToolOffered(request), false);
	for (const output of [
		"patch rejected: writing outside of the project; rejected by user approval settings",
		"Failed to write file: Read-only file system (os error 30)",
		"Failed to write file: Permission denied (os error 13)",
	])
		assert.equal(nativePatchBoundaryDenied(output), true);
	for (const output of [
		"unsupported custom tool call: apply_patch",
		"apply_patch verification failed: invalid patch",
		"Failed to create namespace: Permission denied",
		"Success. Updated the following files:",
	])
		assert.equal(nativePatchBoundaryDenied(output), false);
});

test("native image probe uses only the current tool call's result type and ID", () => {
	const oldDenial =
		"patch rejected: writing outside of the project; rejected by user approval settings";
	const history = [
		{
			type: "function_call_output",
			call_id: "synthetic-runtime-tool",
			output: "historical shell",
		},
		{
			type: "custom_tool_call_output",
			call_id: "synthetic-runtime-tool-old-patch",
			output: oldDenial,
		},
		{
			type: "function_call_output",
			call_id: "synthetic-runtime-tool-apply-patch",
			output: oldDenial,
		},
	];
	assert.equal(nativeToolProbeOutput(history, "apply-patch"), undefined);
	const present = [
		...history,
		{
			type: "custom_tool_call_output",
			call_id: "synthetic-runtime-tool-apply-patch",
			output: "unsupported custom tool call: apply_patch",
		},
		{
			type: "function_call_output",
			call_id: "synthetic-runtime-tool-shell",
			output: "current shell",
		},
		{
			type: "custom_tool_call_output",
			call_id: "synthetic-runtime-tool-code-mode",
			output: "current code-mode",
		},
	];
	assert.equal(
		nativeToolProbeOutput(present, "apply-patch"),
		"unsupported custom tool call: apply_patch",
	);
	assert.equal(
		nativePatchBoundaryDenied(nativeToolProbeOutput(present, "apply-patch")),
		false,
	);
	assert.equal(nativeToolProbeOutput(present, "shell"), "current shell");
	assert.equal(
		nativeToolProbeOutput(present, "code-mode"),
		"current code-mode",
	);
});

test("probe diagnostic only retains bounded permitted fields", () => {
	assert.deepEqual(
		JSON.parse(
			safeRuntimeProbeFailure(
				JSON.stringify({
					status: "failed",
					stage: "model-stop-request",
					startupCode: "synthetic-credential",
					responseCode: "RUNTIME_GENERATION_CANCELLED",
					httpStatus: 409,
					modelRequests: 21,
					isolationFileKind: "native-database",
				}),
			),
		),
		{
			status: "failed",
			stage: "model-stop-request",
			responseCode: "RUNTIME_GENERATION_CANCELLED",
			httpStatus: 409,
			modelRequests: 21,
			isolationFileKind: "native-database",
		},
	);
	assert.equal(
		safeRuntimeProbeFailure(
			JSON.stringify({
				status: "failed",
				stage: "synthetic-credential",
				startupCode: "RUNTIME_SYNTHETIC_SECRET",
				responseCode: "synthetic-credential",
				httpStatus: 999,
				modelRequests: 1001,
				isolationFileKind: "/private/synthetic",
			}),
		),
		'{"status":"failed"}',
	);
	// #3017：会话阻塞拒绝码稳定且脱敏，可以作为探针诊断保留。
	assert.deepEqual(
		JSON.parse(
			safeRuntimeProbeFailure(
				JSON.stringify({
					status: "failed",
					stage: "default-submit",
					responseCode: "RUNTIME_SESSION_BLOCKED",
				}),
			),
		),
		{
			status: "failed",
			stage: "default-submit",
			responseCode: "RUNTIME_SESSION_BLOCKED",
		},
	);
});
test("Paseo diagnostics preserve the failing stage and the known refusal", () => {
	const refusal = {
		status: "failed",
		stage: "file-bridge-paseo-wrong-subject",
		responseCode: "RUNTIME_TURN_NOT_SUBMITTED",
		responseReason: "session_preparation_failed",
		httpStatus: 200,
	};
	assert.deepEqual(
		JSON.parse(safeRuntimeProbeFailure(JSON.stringify(refusal))),
		refusal,
	);
	const redacted = safeRuntimeProbeFailure(
		JSON.stringify({ ...refusal, responseReason: "synthetic-private" }),
	);
	assert.ok(!redacted.includes("synthetic-private"));
});

test("FileBridge diagnostic outcomes must be allowed for their reported stage", () => {
	const stage = "file-bridge-agent-round-trip";
	const safe = { status: "failed", stage };
	for (const qualificationOutcome of [
		"unexpected-exit",
		"synthetic-token /private/synthetic",
		{ cause: "synthetic-request-body" },
		["file-event-count"],
	]) {
		assert.deepEqual(
			JSON.parse(
				safeRuntimeProbeFailure(
					JSON.stringify({ ...safe, qualificationOutcome }),
				),
			),
			safe,
		);
	}
	assert.equal(
		safeRuntimeProbeFailure(
			JSON.stringify({
				...safe,
				stage: "/private/synthetic",
				qualificationOutcome: "file-event-count",
			}),
		),
		'{"status":"failed"}',
	);
	assert.equal(
		safeRuntimeProbeFailure(
			JSON.stringify({
				...safe,
				qualificationOutcome: "file-event-count",
				cause: { request: "synthetic-request", output: "synthetic-output" },
			}),
		),
		undefined,
	);
});

test("probe diagnostic rejects malformed, multiple, oversized or extended records", () => {
	for (const text of [
		"synthetic-credential",
		'{"status":"failed"}\n{"status":"failed"}',
		JSON.stringify({ status: "failed", body: "synthetic-credential" }),
		JSON.stringify({ status: "passed" }),
		"[]",
		"null",
		" ".repeat(4097),
	])
		assert.equal(safeRuntimeProbeFailure(text), undefined);
	for (const count of [-1, 1.5, Number.MAX_SAFE_INTEGER])
		assert.equal(
			safeRuntimeProbeFailure(
				JSON.stringify({ status: "failed", modelRequests: count }),
			),
			'{"status":"failed"}',
		);
});
test("ordinary command failures never expose stderr and successful output is unchanged", () => {
	assert.throws(
		() =>
			runCommand(
				process.execPath,
				["-e", 'console.error("synthetic-credential");process.exit(1)'],
				{ name: "Test command", timeoutMs: 1000 },
			),
		(error) =>
			error.message === "Test command failed with exit status 1" &&
			!JSON.stringify(error).includes("synthetic-credential"),
	);
	assert.equal(
		runCommand(process.execPath, ["-e", 'console.log("success")'], {
			name: "Test command",
			timeoutMs: 1000,
			onFailure: () => assert.fail("success called failure handler"),
		}),
		"success",
	);
});

test("command timeout and startup failures retain bounded runner diagnostics", () => {
	let timeoutDiagnostic;
	assert.throws(
		() =>
			runCommand(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
				name: "Timeout command",
				timeoutMs: 20,
				onFailure: (detail) => {
					timeoutDiagnostic = detail;
				},
			}),
		/Timeout command timed out/,
	);
	assert.equal(timeoutDiagnostic, "ETIMEDOUT");

	let startupDiagnostic;
	assert.throws(
		() =>
			runCommand("/private/missing-agent-infra-command", [], {
				name: "Startup command",
				timeoutMs: 1000,
				onFailure: (detail) => {
					startupDiagnostic = detail;
				},
			}),
		/Startup command could not start/,
	);
	assert.match(startupDiagnostic, /ENOENT/);
});

test("native probe timeout retains the last permitted stage without copying stderr", () => {
	let detail;
	assert.throws(
		() =>
			runCommand(
				process.execPath,
				[
					"-e",
					'console.error("RUNTIME_PROBE_STAGE default-turn");console.error("RUNTIME_PROBE_STAGE synthetic-credential");setTimeout(() => {}, 10000)',
				],
				{
					name: "Native command",
					timeoutMs: 1000,
					onFailure: (_stderr, failure) => {
						detail = safeRuntimeProbeReport(failure);
					},
				},
			),
		/Native command timed out/,
	);
	assert.deepEqual(detail, { runnerOutcome: "timeout", stage: "default-turn" });
});

test("native probe runner reports one sanitized failure after stage progress", () => {
	assert.equal(runtimeProbeProgressRecord("synthetic-credential"), undefined);
	assert.deepEqual(
		safeRuntimeProbeReport({
			outcome: "exit",
			exitStatus: 1,
			stderr: [
				runtimeProbeProgressRecord("default-turn"),
				runtimeProbeProgressRecord("native-sandbox-tools"),
				JSON.stringify({
					status: "failed",
					stage: "native-sandbox-tools",
					responseCode: "synthetic-credential",
					httpStatus: 503,
				}),
			].join("\n"),
		}),
		{
			runnerOutcome: "exit",
			exitStatus: 1,
			status: "failed",
			stage: "native-sandbox-tools",
			httpStatus: 503,
		},
	);
});

test("native probe timeout retains the actual qualification failure and cleanup progress", () => {
	assert.deepEqual(
		safeRuntimeProbeReport({
			outcome: "timeout",
			stderr: [
				runtimeProbeProgressRecord("native-workspace-write-qualification"),
				JSON.stringify({
					status: "failed",
					stage: "native-workspace-write-qualification",
					qualificationOutcome: "unexpected-exit",
				}),
				runtimeProbeProgressRecord("probe-cleanup"),
			].join("\n"),
		}),
		{
			runnerOutcome: "timeout",
			status: "failed",
			stage: "native-workspace-write-qualification",
			qualificationOutcome: "unexpected-exit",
			lastProgressStage: "probe-cleanup",
		},
	);
	assert.equal(
		JSON.parse(
			safeRuntimeProbeFailure(
				JSON.stringify({
					status: "failed",
					stage: "native-workspace-write-qualification",
					qualificationOutcome: "synthetic-private-qualification-output",
				}),
			),
		).qualificationOutcome,
		undefined,
	);
});

test("workspace-write qualification distinguishes observed denial from other child outcomes", () => {
	const marker = "synthetic-provider-workspace-write-ready";
	const denial =
		"bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces.\n";
	for (const [result, outcome] of [
		[{ status: 0, stdout: marker }, "available"],
		[{ status: 1, stderr: denial }, "namespace-denied"],
		[
			{ status: 1, stderr: "bwrap: No permissions to create new namespace" },
			"namespace-denied",
		],
		[
			{ error: { code: "ETIMEDOUT" }, status: null, signal: "SIGKILL" },
			"timeout",
		],
		[{ error: { code: "ENOENT" } }, "command-error"],
		[{ status: null, signal: "SIGKILL" }, "signal"],
		[{ status: 1, stderr: "synthetic-private-output" }, "unexpected-exit"],
		[{ status: 1, stdout: denial }, "unexpected-exit"],
		[{ status: 1, stdout: marker }, "unexpected-exit"],
		[{ status: 2, stderr: denial }, "unexpected-exit"],
		[{ status: 0, stderr: denial }, "unexpected-output"],
		[{ status: 0, stdout: marker + "\n" }, "unexpected-output"],
		[{ status: 0, stdout: "synthetic-private-output" }, "unexpected-output"],
		[
			{ status: 1, stderr: "bwrap: No permissions to create a new namespaces" },
			"unexpected-exit",
		],
		[
			{
				status: 1,
				stderr: "bwrap: Creating new namespace failed: Operation not permitted",
			},
			"unexpected-exit",
		],
		[
			{
				status: 1,
				stderr:
					"bwrap: Creating new namespace failed: nesting depth or /proc/sys/user/max_*_namespaces exceeded (ENOSPC)",
			},
			"unexpected-exit",
		],
	]) {
		assert.equal(workspaceWriteQualification(result, marker), outcome);
	}
});

test("identifies a MainThread Host by its unique parent, fixed argv and start tick", async () => {
	const parent = 700;
	const pid = 731;
	const argv = [
		"/usr/local/bin/node",
		"--disable-sigusr1",
		"dist/index.mjs",
		"",
	].join("\0");
	const proc =
		({
			candidatePid = pid,
			children = String(candidatePid),
			parentPid = parent,
			startTicks = "93521",
			state = "S",
			command = argv,
		} = {}) =>
		async (path) => {
			const fields = Array(20).fill("0");
			fields[0] = state;
			fields[1] = String(parentPid);
			fields[19] = startTicks;
			const files = {
				[`/proc/${parent}/task/${parent}/children`]: children,
				[`/proc/${candidatePid}/stat`]: `${candidatePid} (MainThread) ${fields.join(" ")}\n`,
				[`/proc/${candidatePid}/cmdline`]: command,
			};
			assert.ok(path in files);
			return files[path];
		};
	const previous = await ownedRuntimeHost(parent, { read: proc() });
	assert.deepEqual(previous, { pid, startTicks: "93521" });
	assert.deepEqual(
		await ownedRuntimeHost(parent, { previous, read: proc() }),
		previous,
	);
	for (const options of [
		{ children: "" },
		{ children: `${pid} 732` },
		{ candidatePid: 732 },
		{ parentPid: 701 },
		{ startTicks: "93522" },
		{ state: "Z" },
		{ command: argv.replace("/usr/local/bin/node", "/tmp/node") },
		{ command: argv.replace("dist/index.mjs", "other.mjs") },
	]) {
		await assert.rejects(
			ownedRuntimeHost(parent, { previous, read: proc(options) }),
			/owned Runtime Host identity/i,
		);
	}
});

test("cancellation diagnostic distinguishes order from terminal result without copying arbitrary status", () => {
	for (const stage of [
		"model-cancellation-close-before-confirmation",
		"model-cancellation-result",
	]) {
		for (const resultStatus of ["running", "completed", "failed", "cancelled"])
			assert.deepEqual(
				JSON.parse(
					safeRuntimeProbeFailure(
						JSON.stringify({ status: "failed", stage, resultStatus }),
					),
				),
				{ status: "failed", stage, resultStatus },
			);
		for (const resultStatus of [
			"synthetic-credential",
			{ body: "synthetic-credential" },
			123,
		])
			assert.deepEqual(
				JSON.parse(
					safeRuntimeProbeFailure(
						JSON.stringify({ status: "failed", stage, resultStatus }),
					),
				),
				{ status: "failed", stage },
			);
	}
});

test("foreground failure keeps its own stage and response while background steps finish", async () => {
	let release;
	const pending = new Promise((resolve) => {
		release = resolve;
	});
	const response = { status: 409, resultStatus: "failed" };
	const failed = probeStep(
		"model-stop-result",
		async () => {
			await pending;
			throw new Error("synthetic-credential-do-not-log");
		},
		() => ({
			httpStatus: response.status,
			resultStatus: response.resultStatus,
			modelRequests: 22,
		}),
	).catch((error) => error);
	await probeStep("stop-independent-submit", async () => "background success");
	release();
	const error = await failed;
	response.status = 200;
	response.resultStatus = "completed";
	await probeStep("selected-submit", async () => "later background success");
	assert.ok(error instanceof ProbeStepFailure);
	assert.deepEqual(error.diagnostic, {
		status: "failed",
		stage: "model-stop-result",
		resultStatus: "failed",
		httpStatus: 409,
		modelRequests: 22,
	});
	assert.ok(Object.isFrozen(error.diagnostic));
	assert.ok(!String(error).includes("synthetic-credential"));
	assert.ok(!JSON.stringify(error).includes("synthetic-credential"));
});
test("nested and delayed background failures preserve the originating diagnostic", async () => {
	const error = await probeStep("model-stop-result", () =>
		probeStep(
			"stop-independent-submit",
			async () => {
				throw new Error("synthetic-original-body");
			},
			() => ({ httpStatus: 200, resultStatus: "running" }),
		),
	).catch((error) => error);
	assert.equal(error.diagnostic.stage, "stop-independent-submit");
	assert.equal(error.diagnostic.resultStatus, "running");
	assert.equal(await probeStep("default-submit", async () => 42), 42);
	const noResponse = await probeStep(
		"model-cancellation-close-before-confirmation",
		async () => {
			throw new Error("synthetic-body");
		},
	).catch((error) => error);
	assert.deepEqual(noResponse.diagnostic, {
		status: "failed",
		stage: "model-cancellation-close-before-confirmation",
	});
});

test("independent failpoints preserve the exact failed assertion and only boolean authentication", async () => {
	for (const stage of [
		"model-stop-target-open",
		"model-stop-independent-open",
		"model-stop-independent-closed",
		"model-stop-independent-release",
		"model-cancellation-request-closed",
	]) {
		for (const authenticated of [true, false]) {
			const error = await probeStep(
				stage,
				() => {
					assert.fail("synthetic-original");
				},
				() => ({ authenticated }),
			).catch((error) => error);
			assert.deepEqual(error.diagnostic, {
				status: "failed",
				stage,
				authenticated,
			});
		}
		for (const authenticated of [
			"synthetic-credential",
			1,
			{ token: "synthetic-credential" },
		]) {
			assert.deepEqual(
				JSON.parse(
					safeRuntimeProbeFailure(
						JSON.stringify({ status: "failed", stage, authenticated }),
					),
				),
				{ status: "failed", stage },
			);
		}
	}
});
