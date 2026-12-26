import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { unpack } from "../deploy/ack/preflight-results.ts";
import { isolate } from "./support/p3-initial-results.mjs";
import { fixedP3App, p3AppSource } from "./support/p3-model-egress.mjs";
import { reviewedInstall } from "./support/p3-reviewed-preflight.mjs";

const preload = new URL("./support/p3-apply-budget-child.mjs", import.meta.url);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const kinds = [
	"Pod",
	"Secret",
	"PersistentVolumeClaim",
	"NetworkPolicy",
	"ServiceAccount",
];
const ids = ["codex", "claude", "opencode", "pi"];
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const lines = (file) =>
	fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
const steps = (rows, step) => rows.filter((row) => row.step === step);
async function run(t, sdk, fault, id = "codex") {
	const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "ordinary-"));
	const log = join(root, "command.log");
	const fd = fs.openSync(log, "ax", 0o600);
	const now = Date.now;
	const mask = process.umask(0o077);
	const fetch = globalThis.fetch;
	globalThis.fetch = () => assert.fail("unexpected request");
	const hooks = isolate(root);
	t.after(() => {
		hooks.deregister();
		t.mock.restoreAll();
		globalThis.fetch = fetch;
		Date.now = now;
		process.umask(mask);
		fs.closeSync(fd);
		fs.rmSync(root, { recursive: true, force: true });
	});
	const app = await fixedP3App(root);
	if (!app) return t.skip("fixed p3 App source absent from shallow checkout");
	const { measurePreviewTemplatePreflight } = await import(
		"../deploy/ack/preview-template-preflight.ts"
	);
	const scene = {
		ordinary: { sdk },
		id,
		fault,
		budget: { balance: fault === "unavailable" ? 60 : 48 },
	};
	fs.writeFileSync(join(root, "scene"), JSON.stringify(scene), { mode: 0o600 });
	const state = await reviewedInstall(t, root, app, scene);
	const stage = join(root, "preview-template-preflight-p3");
	const trace = () => lines(join(root, "trace")).map((row) => JSON.parse(row));
	const logs = () => lines(log);
	let measure;
	let activated = 0;
	let error;
	try {
		await state.apply((input) => {
			measure = () =>
				measurePreviewTemplatePreflight({
					...input,
					log: fd,
					assertMaterialsCurrent(file) {
						activated++;
						assert(file.endsWith("/.secrets/p3/material/relay-key"));
					},
					env: {
						...input.env,
						GITHUB_WORKSPACE: p3AppSource,
						AGENT_INFRA_SOURCE_WORKTREE: app,
						AGENT_INFRA_PREVIEW_LOG_FILE: log,
						AGENT_INFRA_PREFLIGHT_PORT: "35009",
						NODE_OPTIONS: "--import=" + preload.href,
						TMPDIR: root,
						PATH: join(root, "bin") + ":" + process.env.PATH,
					},
				});
			return measure();
		});
	} catch (cause) {
		error = cause;
	}
	const rows = trace();
	if (!fault) assert.equal(error, state.stop);
	else assert.equal(error?.message, "PREVIEW_PREFLIGHT_MEASUREMENT_FAILED");
	const archive = join(stage, "preflight-results");
	const launched = fault ? ids.slice(0, ids.indexOf(id) + 1) : ids;
	assert.equal(activated, launched.length);
	for (const step of ["outer", "inner", "forward", "intent", "material"])
		assert.deepEqual(
			steps(rows, step).map((row) => row.id),
			launched,
		);
	assert.equal(
		new Set(steps(rows, "intent").map((row) => row.executionId)).size,
		launched.length,
	);
	assert.equal(steps(rows, "retired").length, launched.length * 5);
	assert.equal(fs.existsSync(archive), !fault);
	const snapshot = !fault && unpack(fs.readFileSync(archive, "utf8"))[0];
	assert.equal(state.requests.length, fault ? 21 : 42);
	assert.equal(
		lines(join(root, "scope-reads")).length,
		fault ? 9 + 9 * launched.length : 48,
	);
	const text = logs().join("\n");
	assert.doesNotMatch(
		text,
		/privateKeyField|model-credential|synthetic-relay|hostSessionRef"|operationRef"|attemptRef"/,
	);
	const records = (label) =>
		logs()
			.filter((line) => line.startsWith(label + " "))
			.map((line) => JSON.parse(line.slice(label.length + 1)));
	const submissions = records("initial-model-egress");
	assert.equal(submissions.length, launched.length);
	const observed = [
		"test-model",
		"test-model",
		"anthropic_test-model",
		"configured_test-model",
	];
	for (const [i, name] of launched.entries()) {
		const own = rows.filter((row) => row.id === name);
		const on = (step) => steps(own, step);
		const { executionId, intentSha256 } = on("intent")[0];
		const { outputDirectory } = read(join(stage, name + "-r1.json"));
		const file = (name) => fs.readFileSync(join(outputDirectory, name));
		assert.equal(hash(file("submit-intent.json")), intentSha256);
		const { frozen } = JSON.parse(file("submit-intent.json"));
		assert.equal(frozen.executionId, executionId);
		assert.equal(frozen.executionSource, "eval");
		assert.equal(frozen.channelId, "isolated-template-validation");
		const transport = i === 0 || (sdk && i >= 2) ? "paseo-sdk-pod" : undefined;
		assert.equal(on("inner")[0].transport, transport);
		assert.equal(on("outer")[0].transport, transport);
		assert.notEqual(on("inner")[0].pid, on("outer")[0].pid);
		assert.notEqual(on("outer")[0].pid, process.pid);
		for (const row of own)
			if (row.executionId) assert.equal(row.executionId, executionId);
		for (const step of ["delete", "retired"])
			assert.deepEqual(
				on(step).map((row) => row.kind),
				kinds,
			);
		assert.equal(submissions[i].scope.intentSha256, intentSha256);
		const accounts = steps(rows, "account").filter(
			(row) => row.executionId === executionId,
		);
		const reports = records("initial-account").filter(
			(row) => row.intentSha256 === intentSha256,
		);
		const failure = Boolean(fault) && name === id;
		const delivered =
			!failure ||
			fault === "wrong-model" ||
			fault === "unsettled-pi" ||
			fault === "upstream-failed";
		assert.equal(on("key").length, Number(delivered || fault === "wrong-key"));
		assert.equal(
			on("late-refused").length,
			Number(failure && fault === "no-admission"),
		);
		assert.equal(
			on("duplicate-refused").length,
			Number(delivered && name === "codex"),
		);
		assert.equal(on("host").length, Number(delivered));
		assert.equal(on("host-error").length, 0);
		assert.equal(submissions[i].submitted, failure ? "unknown" : "accepted");
		const runtime = logs()
			.filter((line) =>
				line.startsWith(
					"initial-preflight executionSha256=" +
						hash(executionId) +
						" runtime ",
				),
			)
			.map((line) => JSON.parse(line.split(" runtime ")[1]));
		assert.equal(
			runtime.filter((row) => row.accepted).length,
			Number(delivered),
		);
		if (delivered) {
			assert.equal(runtime[0].hostSessionRefSha256, on("host")[0].session);
			const reads = on("read");
			assert(reads.length >= 1);
			for (const [j, page] of reads.entries())
				assert.equal(page.afterCursor, j ? reads[j - 1].cursor : null);
		}
		const counts = [
			"current",
			"key",
			"authorize",
			"upstream",
			"host",
			"read",
			"phase",
			"model",
			"journal",
			"retired",
		].map((step) => on(step).length);
		t.diagnostic(
			JSON.stringify([
				fault || "ok",
				name,
				counts,
				accounts.length,
				on("model").map((m) => m.usage),
			]),
		);
		if (failure) {
			assert.equal(accounts.length, 0);
			assert.equal(reports.length, 0);
			for (const step of ["inner-result", "outer-result", "journal"])
				assert.equal(on(step).length, 0);
			if (!delivered) {
				for (const step of [
					"authorize",
					"upstream",
					"read",
					"phase",
					"model",
					"terminal",
				])
					assert.equal(on(step).length, 0);
				assert.match(
					text,
					/TEMPLATE_PREFLIGHT_FAILED stage=runtime-submit code=PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE/,
				);
				assert.equal(
					on("current").length,
					Number(
						!["unavailable", "no-receiver", "different-model"].includes(fault),
					),
				);
			} else if (fault === "upstream-failed") {
				assert.equal(on("upstream").length, 1);
				assert.equal(on("model").length, 0);
				assert.deepEqual(
					on("phase").map((row) => row.phase),
					["intent", "started", "failed"],
				);
				assert.match(
					text,
					/TEMPLATE_PREFLIGHT_FAILED stage=terminal-evidence code=TEMPLATE_PREFLIGHT_MODEL_FACT_FAILED/,
				);
			} else if (fault === "wrong-model") {
				assert.equal(on("phase")[0].model.modelId, observed[i] + "_other");
				assert.match(
					text,
					/TEMPLATE_PREFLIGHT_FAILED stage=terminal-evidence code=TEMPLATE_PREFLIGHT_BINDING_INVALID/,
				);
			} else {
				assert.equal(on("model").length, 1);
				assert.deepEqual(
					on("terminal").map((r) => r.status),
					["unknown"],
				);
				assert.match(
					text,
					/TEMPLATE_PREFLIGHT_FAILED stage=terminal-evidence code=TEMPLATE_PREFLIGHT_RUNTIME_UNKNOWN/,
				);
			}
			continue;
		}
		const count = i === 0 ? 2 : 1;
		for (const step of ["current", "inner-result", "outer-result", "terminal"])
			assert.equal(on(step).length, 1);
		for (const step of ["authorize", "upstream", "model"])
			assert.equal(on(step).length, count);
		assert.equal(on("terminal")[0].status, "completed");
		assert.deepEqual(
			on("journal").map((row) => row.count),
			transport ? [3 * count] : [],
		);
		const turn = on("inner-result")[0].value;
		const returned = on("outer-result")[0].value;
		assert.deepEqual(returned.turn, turn);
		assert.equal(turn.intentSha256, intentSha256);
		assert.equal(turn.hostSessionRefSha256, on("host")[0].session);
		assert.equal(hash(file("in-flight.json")), turn.checkpointSha256);
		assert.equal(
			hash(file("owned-resource-identities.json")),
			returned.cleanup.sha256,
		);
		assert.deepEqual(
			returned.cleanup.states,
			Object.fromEntries(kinds.map((k) => [k, "deleted"])),
		);
		const expected = on("model").map(({ operationSha256, attemptSha256 }) => ({
			operationSha256,
			attemptSha256,
			usage:
				i === 2 && !sdk ? "unreported" : { inputTokens: 10, outputTokens: 2 },
		}));
		assert.deepEqual(turn.operations, expected);
		assert.deepEqual(
			on("phase").map((row) => [row.operation, row.attempt, row.phase]),
			expected.flatMap((op) =>
				["intent", "started", "completed"].map((phase) => [
					op.operationSha256,
					op.attemptSha256,
					phase,
				]),
			),
		);
		for (const { model } of on("phase")) {
			assert.equal(model.modelId, observed[i]);
			assert.equal(model.modelOptionId, "test:model");
			assert.equal(model.configVersion, "v1");
			assert.equal(model.reasoningLevel, "high");
		}
		assert.deepEqual(
			accounts.map((row) => [row.operation, row.attempt]),
			expected.map((op) => [op.operationSha256, op.attemptSha256]),
		);
		assert.deepEqual(
			reports,
			expected.map((op) => ({
				intentSha256,
				...op,
				result: "completed",
				fee: "pending",
			})),
		);
		const bytes = file("template-model-preflight.receipt.json");
		assert.equal(hash(bytes), turn.rawSha256);
		const raw = JSON.parse(bytes);
		assert.equal(raw.modelId, "test-model");
		assert.equal(raw.modelFactSource, "protected-driver-journal");
		assert.equal(raw.modelFactsInV4EventStream, true);
		assert.deepEqual(raw.nativeTelemetryModelIds, [observed[i]]);
		assert.equal(raw.initialResultHashes.length, count);
		if (snapshot) {
			for (const [type, digest] of [
				["candidate", turn.candidateSha256],
				["preflight", returned.preflightSha256],
			]) {
				const item = Buffer.from(
					snapshot.files[
						"evidence/template-validation/" + name + "/" + type + ".json"
					],
					"base64",
				);
				assert.equal(hash(item), digest);
				assert.equal(JSON.parse(item).executionId, executionId);
				assert.equal(JSON.parse(item).modelId, "test-model");
			}
		}
	}
	if (fault) {
		// A new batch needs its own 42 reads before even opening the
		// original stage. With enough left, the exclusive directory
		// creation is the next stop. Neither path reissues a Turn.
		const directoryCheck = fault === "unavailable";
		const reads = lines(join(root, "scope-reads")).length;
		await assert.rejects(
			measure(),
			directoryCheck
				? { code: "EEXIST" }
				: { message: "PREVIEW_P3_SCOPE_UNVERIFIED" },
		);
		assert.equal(
			lines(join(root, "scope-reads")).length,
			reads + (directoryCheck ? 3 : 1),
		);
		assert.deepEqual(trace(), rows);
		assert.equal(logs().join("\n"), text);
		assert.equal(activated, launched.length);
	}
}
test("ordinary V4 original signed Turn via three Native drivers", (t) =>
	run(t, false));
test("ordinary V4 original signed Turn via three SDK drivers", (t) =>
	run(t, true));
for (const fault of [
	"unavailable",
	"no-receiver",
	"no-admission",
	"wrong-principal",
	"wrong-subject",
	"different-model",
	"expired",
	"payer",
	"wrong-key",
	"wrong-version",
]) {
	test("ordinary V4 blocks before delivery: " + fault, (t) =>
		run(t, false, fault),
	);
}
test("ordinary V4 revoked before Claude", (t) =>
	run(t, false, "revoked", "claude"));
test("ordinary V4 wrong SDK name", (t) =>
	run(t, true, "wrong-model", "opencode"));
test("ordinary V4 Pi missing settled", (t) =>
	run(t, false, "unsettled-pi", "pi"));
test("ordinary V4 upstream failure after original Host acceptance", (t) =>
	run(t, false, "upstream-failed"));
