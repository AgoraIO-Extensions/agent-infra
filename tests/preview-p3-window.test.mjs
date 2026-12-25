import assert from "node:assert/strict";
import child from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { openPreviewLog } from "../deploy/ack/preview-deploy.ts";
import {
	initialPreflightWindow,
	initialWriteWindow,
} from "../deploy/ack/preview-initial-evidence.ts";
import {
	currentP3Scope,
	reviewedP3Window,
} from "../deploy/ack/preview-p3-scope.ts";
import {
	p3Application,
	p3Deadline,
} from "../deploy/ack/preview-p3-sequence.ts";
import {
	initialSlotWriter,
	updateSlot,
} from "../deploy/ack/preview-slot-writer.ts";
import { measurePreparedPreviewJobs } from "../deploy/ack/preview-template-preflight.ts";
import { initialRelayBinding } from "../deploy/ack/template-model-egress.ts";
import { initialTarget, p3Run } from "./support/p3-model-egress.mjs";
import {
	checkReads,
	reviewedTransport,
} from "./support/p3-reviewed-preflight.mjs";

const namespace = "agent-infra-preview-p3";
const job = { namespace, sourceCommit: p3Application, templateId: "codex" };
const end = p3Deadline - 60_000;

test("the initial window and its relay approval must arrive together before starting a template", () => {
	const { initialRelay } = initialTarget(end);
	for (const input of [
		{ initialDeadline: end },
		{ initialRelay },
		{ initialDeadline: end, initialRelay: null },
		{ initialDeadline: end + 1, initialRelay },
	]) {
		assert.throws(
			() => measurePreparedPreviewJobs({ prepared: [], ...input }),
			/PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/,
		);
	}
});

function setup(t) {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: end - 1 });
	const root = mkdtempSync(join(tmpdir(), "p3-window-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

test("the p3 child cannot extend the original window or switch application or namespace", (t) => {
	setup(t);
	const bound = initialPreflightWindow(job, String(end));
	for (const invalid of ["", String(p3Deadline + 1), "NaN", "1e12"])
		assert.throws(() => initialPreflightWindow(job, invalid));
	for (const bad of [
		{ namespace: "agent-infra-preview-p2" },
		{ sourceCommit: "a".repeat(40) },
	])
		assert.throws(() =>
			initialPreflightWindow({ ...job, ...bad }, String(end)),
		);
	bound.check();
	t.mock.timers.tick(1);
	assert.throws(bound.check, /PREVIEW_INITIAL_NETWORK_INVALID/);
});

for (const phase of ["changing", "helm-start"])
	test(
		"expiry during " + phase + " namespace read prevents its marker PATCH",
		(t) => {
			const dir = setup(t);
			const event = join(dir, "event");
			const inventory = join(dir, "inventory");
			writeFileSync(
				event,
				JSON.stringify({
					inputs: {
						slot: "p3",
						command: "deploy",
						branch: "main",
						source_sha: p3Application,
					},
				}),
			);
			writeFileSync(inventory, "");
			const repository = "AgoraIO-Extensions/agent-infra";
			const env = {
				GITHUB_REPOSITORY: repository,
				GITHUB_REF: "refs/heads/main",
				GITHUB_REF_PROTECTED: "true",
				GITHUB_EVENT_NAME: "workflow_dispatch",
				GITHUB_WORKFLOW_REF:
					repository + "/.github/workflows/deploy-preview.yml@refs/heads/main",
				GITHUB_RUN_ID: "421",
				GITHUB_RUN_ATTEMPT: "1",
				GITHUB_EVENT_PATH: event,
				AGENT_INFRA_KUBECONFIG: "synthetic",
				AGENT_INFRA_PREVIEW_NAMESPACE_UID: "uid",
				AGENT_INFRA_PREVIEW_FIRST_INSTALL: "true",
				AGENT_INFRA_PREVIEW_OBJECTS: inventory,
			};
			const marker = {
				state: phase === "changing" ? "initializing" : "changing",
				runId: "421",
				attempt: "1",
				namespaceUid: "uid",
				slot: "p3",
			};
			for (const expire of [false, true]) {
				const calls = [];
				const run = initialSlotWriter(
					initialWriteWindow(end).check,
					(tool, args) => {
						assert.equal(tool, "kubectl");
						const [, , verb, kind] = args;
						calls.push(verb);
						if (verb === "patch") return "8";
						if (kind === "secret")
							return JSON.stringify({
								metadata: {
									resourceVersion: "7",
									uid: "marker",
									namespace,
									name: "preview-slot-status",
								},
								data: Object.fromEntries(
									Object.entries(marker).map(([k, v]) => [
										k,
										Buffer.from(v).toString("base64"),
									]),
								),
							});
						if (expire) t.mock.timers.tick(1);
						return JSON.stringify({
							metadata: {
								uid: "uid",
								name: namespace,
								labels: {
									"agent-infra.agora.io/environment": "p3",
									"agent-infra.agora.io/preview-status": "ready",
								},
							},
						});
					},
				);
				const apply = () =>
					updateSlot(
						phase,
						namespace,
						"agent-infra",
						env,
						run,
						phase === "changing" ? undefined : "7",
					);
				if (expire) assert.throws(apply, /PREVIEW_STATE_UNAVAILABLE/);
				else assert.equal(apply(), "8");
				assert.deepEqual(
					calls,
					expire ? ["get", "get"] : ["get", "get", "patch"],
				);
			}
		},
	);

for (const mode of [
	"before-spawn",
	"next-template",
	"timeout",
	"unknown",
	"unknown-submit",
	"intent",
	"forward-interrupted",
	"after-clean-failure",
	"missing-job",
	"missing-original",
	"duplicate-job",
	"another-directory",
	"wrong-first",
	"wrong-template-and-slot",
	"non-fixed-app",
	"other-slot",
	"reviewed-non-fixed-app",
	"reviewed-other-slot",
	"other-run",
	"other-attempt",
	"missing-batch",
	"missing-log",
	"missing-material-check",
	"reordered-jobs",
	"later-job-swapped",
	"job-changed",
	"repeat",
	"unsigned-exit",
	"extra-message",
	"partial-result",
	"lost-pipe",
	"reentry",
]) {
	test("initial preflight starts no new operation on " + mode, async (t) => {
		const root = setup(t);
		const path = join(root, "preview.log");
		const log = openPreviewLog(path);
		t.after(() => closeSync(log));
		writeFileSync(log, "prior step\n");
		const { initialRelay, ...target } = initialTarget(end);
		const env = {
			...p3Run,
			GH_TOKEN: "writer-only",
			GITHUB_TOKEN: "writer-only",
		};
		let window;
		if (mode.startsWith("reviewed-")) {
			const { f } = reviewedTransport(root, "writer", mode, t);
			const reviewed = currentP3Scope(f.executorSha, "model", {
				point: "batch",
			});
			window = { ...reviewedP3Window(reviewed), reviewed };
			env.GITHUB_SHA = f.executorSha;
			env.PREVIEW_CONFIGURATION_VERSION = f.record.configurationVersion;
			const { namespaceUid, clusterUid, installationId } = f;
			target.validationContext = {
				...target.validationContext,
				namespaceUid,
				clusterUid,
				installationId,
			};
			Object.assign(
				initialRelay,
				initialRelayBinding(
					target,
					env,
					initialRelay.configurationSha256,
					initialRelay.networkSha256,
					window.deadline,
					reviewed,
				),
				{ pendingAt: f.now },
			);
		}
		const { publicKey } = generateKeyPairSync("ed25519");
		const jobs = new Map();
		const prepared = ["codex", "claude", "opencode", "pi"].map((id) => {
			const directory =
				mode === "another-directory" && id === "claude"
					? join(root, "another")
					: root;
			if (directory !== root) mkdirSync(directory);
			const file = join(directory, id + ".job.json");
			// In the reviewed batch only the last top-level identity is wrong.
			// The relay context and all four byte comparisons still match.
			const fault = id === "pi" ? mode.replace(/^reviewed-/, "") : mode;
			const item = {
				...job,
				...target,
				templateId: id,
				outputDirectory: join(directory, id),
				// A malformed template still fails before the window identity check.
				...(mode === "wrong-template-and-slot" &&
					id === "codex" && {
						templateId: "claude",
						namespace: "agent-infra-preview-p2",
					}),
				...(fault === "non-fixed-app" && { sourceCommit: "d".repeat(40) }),
				...(fault === "other-slot" && { namespace: "agent-infra-preview-p2" }),
			};
			jobs.set(id, structuredClone(item));
			if (mode === "wrong-first" && id === "codex")
				item.grantPrivateKeyFile = "other-batch";
			if (mode === "later-job-swapped" && id === "claude")
				item.configurationRevision = "swapped";
			writeFileSync(file, JSON.stringify(item, null, 2) + "\n", {
				mode: 0o600,
			});
			return file;
		});
		if (mode === "reordered-jobs") prepared.reverse();
		if (mode === "missing-job") prepared.pop();
		if (mode === "missing-original") jobs.delete("claude");
		if (mode === "duplicate-job") prepared[2] = prepared[1];
		if (mode === "other-run") initialRelay.runId = "422";
		if (mode === "other-attempt") initialRelay.attempt = "2";
		let started = 0;
		let stopped = false;
		let received;
		let deliveryError;
		const unexpected = ["repeat", "extra-message", "partial-result"].includes(
			mode,
		);
		const fork = t.mock.method(child, "fork", (_cmd, [run], options) => {
			assert.match(readFileSync(path, "utf8"), /attempt 1 run=421\/1 measure=/);
			assert.equal(
				options.env.AGENT_INFRA_P3_INITIAL_WRITE_UNTIL,
				String(window?.deadline ?? end),
			);
			assert.equal(options.env.GH_TOKEN, undefined);
			assert.equal(options.env.GITHUB_TOKEN, undefined);
			assert.equal(options.stdio.at(-1), "ipc");
			assert.equal(JSON.parse(readFileSync(run)).templateId, "codex");
			started++;
			const worker = new EventEmitter();
			worker.connected = true;
			worker.stderr = new PassThrough();
			worker.kill = () => {
				stopped = true;
				worker.emit("close", null, "SIGTERM");
			};
			const digest = createHash("sha256")
				.update(readFileSync(run))
				.digest("hex");
			worker.send = (measurement, sent) => {
				assert.equal(received, undefined);
				received = measurement;
				if (mode === "lost-pipe") return sent(new Error("lost"));
				sent(null);
				if (mode === "timeout") return t.mock.timers.tick(20 * 60_000);
				if (unexpected) {
					const frame =
						mode === "repeat"
							? digest
							: mode === "extra-message"
								? { measureId: measurement.measureId }
								: { turn: {}, cleanup: {}, preflightSha256: digest };
					// A synchronous second send must fail the test, even with a
					// frozen clock. Only the parent's kill can set stopped.
					try {
						worker.emit("message", frame);
					} catch (error) {
						deliveryError = error;
					}
					if (!stopped) worker.emit("close", 1, null);
					return;
				}
				if (mode === "intent") {
					const output = join(root, "codex-r1");
					mkdirSync(output);
					writeFileSync(join(output, "submit-intent.json"), "{}");
				} else if (!["forward-interrupted", "reentry"].includes(mode))
					t.mock.timers.tick(1);
				if (mode === "next-template") return worker.emit("close", 0, null);
				worker.stderr.write(
					mode === "unknown"
						? "unrecognized response"
						: mode === "unknown-submit"
							? "TEMPLATE_PREFLIGHT_FAILED stage=runtime-submit code=CONNECTION_ERROR\n"
							: "TEMPLATE_PREFLIGHT_FAILED stage=port-forward code=PORT_FORWARD_FAILED\n",
				);
				worker.emit("close", 1, null);
			};
			queueMicrotask(() => {
				if (mode === "unsigned-exit") worker.emit("close", 0, null);
				else
					worker.emit("message", mode === "job-changed" ? "different" : digest);
			});
			return worker;
		});
		syncBuiltinESMExports();
		t.after(() => {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		});
		const originals = t.mock.method(jobs, "get");
		const check = t.mock.fn();
		const measure = async () =>
			measurePreparedPreviewJobs({
				prepared,
				log: mode === "missing-log" ? undefined : log,
				stage: join(root, "stage"),
				workspace: root,
				env,
				initialRelay,
				initialBatch:
					mode === "missing-batch" ? undefined : { publicKey, jobs, window },
				attempts: 2,
				check,
				assertMaterialsCurrent:
					mode === "missing-material-check"
						? undefined
						: () => {
								if (mode === "before-spawn") t.mock.timers.tick(1);
							},
				initialDeadline: window?.deadline ?? end,
			});
		const invalidWindow = [
			"before-spawn",
			"non-fixed-app",
			"other-slot",
			"reviewed-non-fixed-app",
			"reviewed-other-slot",
		].includes(mode);
		const invalidRun = ["other-run", "other-attempt"].includes(mode);
		await assert.rejects(
			measure,
			invalidWindow
				? { code: "ERR_ASSERTION", message: "PREVIEW_INITIAL_NETWORK_INVALID" }
				: invalidRun
					? { code: "ERR_ASSERTION", message: "PREFLIGHT_NETWORK_DRIFT" }
					: /PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/,
		);
		assert.ifError(deliveryError);
		if (mode === "reentry") await assert.rejects(measure, { code: "EEXIST" });
		const stoppedBeforeStart =
			invalidWindow ||
			invalidRun ||
			[
				"wrong-first",
				"wrong-template-and-slot",
				"later-job-swapped",
				"missing-batch",
				"missing-original",
				"missing-job",
				"missing-log",
				"missing-material-check",
				"reordered-jobs",
				"duplicate-job",
				"another-directory",
			].includes(mode);
		assert.equal(started, stoppedBeforeStart ? 0 : 1);
		if (["job-changed", "unsigned-exit"].includes(mode))
			assert.equal(received, undefined);
		const record = readFileSync(path, "utf8");
		assert.doesNotMatch(record, /passed|writer-only|unrecognized response/);
		if (stoppedBeforeStart) {
			if (invalidWindow || invalidRun || mode === "wrong-template-and-slot") {
				assert.deepEqual(
					originals.mock.calls.map((call) => call.arguments[0]),
					window || mode === "before-spawn" ? [...jobs.keys()] : ["codex"],
				);
			}
			assert.equal(check.mock.callCount(), mode === "before-spawn" ? 1 : 0);
			assert.equal(fork.mock.callCount(), 0);
			assert.equal(received, undefined);
			if (window) checkReads(root, ["writer"]);
			assert.equal(record, "prior step\n");
			assert(!existsSync(join(root, "stage", "codex-r1.json")));
		} else {
			assert.equal(record.match(/model preflight /g)?.length, 1);
			assert.match(record, /initial-model-egress unavailable/);
		}
		if (unexpected || ["lost-pipe", "job-changed"].includes(mode))
			assert(stopped);
		if (unexpected) {
			assert.equal(
				record,
				`prior step\nmodel preflight codex attempt 1 run=421/1 measure=${received.measureId}\n` +
					"initial-model-egress unavailable\n" +
					"TEMPLATE_PREFLIGHT_FAILED stage=unknown code=ABORTED\n",
			);
			await assert.rejects(measure, { code: "EEXIST" });
			assert.equal(fork.mock.callCount(), 1);
			assert.equal(readFileSync(path, "utf8"), record);
		}
		if (mode === "next-template")
			assert.match(record, /TEMPLATE_PREFLIGHT_BINDING_INVALID/);
		if (mode === "timeout") assert.match(record, /code=TIMEOUT/);
		if (mode === "unknown-submit")
			assert.equal(
				record,
				`prior step\nmodel preflight codex attempt 1 run=421/1 measure=${received.measureId}\n` +
					"initial-model-egress unavailable\n" +
					"TEMPLATE_PREFLIGHT_FAILED stage=runtime-submit code=CONNECTION_ERROR\n",
			);
	});
}
