import assert from "node:assert/strict";
import child from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	closeSync,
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
	p3Application,
	p3Deadline,
} from "../deploy/ack/preview-p3-sequence.ts";
import {
	initialSlotWriter,
	updateSlot,
} from "../deploy/ack/preview-slot-writer.ts";
import { measurePreparedPreviewJobs } from "../deploy/ack/preview-template-preflight.ts";
import { initialTarget, p3Run } from "./support/p3-model-egress.mjs";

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
	"missing-batch",
	"missing-log",
	"missing-material-check",
	"reordered-jobs",
	"later-job-swapped",
	"job-changed",
	"repeat",
	"unsigned-exit",
	"readback",
	"readback-other-measure",
	"readback-extra-field",
	"readback-repeated",
]) {
	test("initial preflight starts no new operation on " + mode, async (t) => {
		const root = setup(t);
		const path = join(root, "preview.log");
		const log = openPreviewLog(path);
		t.after(() => closeSync(log));
		writeFileSync(log, "prior step\n");
		const { initialRelay, ...target } = initialTarget(end);
		const { publicKey } = generateKeyPairSync("ed25519");
		const jobs = new Map();
		const prepared = ["codex", "pi", "opencode", "claude"].map((id) => {
			const file = join(root, id + ".json");
			const item = {
				...job,
				...target,
				templateId: id,
				outputDirectory: join(root, id),
			};
			jobs.set(id, structuredClone(item));
			if (mode === "later-job-swapped" && id === "claude")
				item.configurationRevision = "swapped";
			writeFileSync(file, JSON.stringify(item, null, 2) + "\n", {
				mode: 0o600,
			});
			return file;
		});
		if (mode === "reordered-jobs") prepared.reverse();
		let started = 0;
		let stopped = false;
		let received;
		t.mock.method(child, "fork", (_cmd, [run], options) => {
			assert.match(readFileSync(path, "utf8"), /attempt 1 run=421\/1 measure=/);
			assert.equal(options.env.AGENT_INFRA_P3_INITIAL_WRITE_UNTIL, String(end));
			assert.equal(options.env.GH_TOKEN, undefined);
			assert.equal(options.env.GITHUB_TOKEN, undefined);
			assert.equal(options.stdio.at(-1), "ipc");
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
				received = measurement;
				sent(null);
				if (mode === "timeout") return t.mock.timers.tick(20 * 60_000);
				if (mode === "repeat") return worker.emit("message", digest);
				if (mode.startsWith("readback")) {
					const notice = {
						measureId: measurement.measureId,
						readbackSha256: createHash("sha256")
							.update("receipt")
							.digest("hex"),
					};
					if (mode === "readback-other-measure") notice.measureId = "other";
					if (mode === "readback-extra-field") notice.extra = "writer-only";
					worker.emit("message", notice);
					if (mode === "readback-repeated") worker.emit("message", notice);
					if (!stopped) worker.emit("close", 0, null);
					return;
				}
				if (mode === "intent") {
					const output = join(root, "codex-r1");
					mkdirSync(output);
					writeFileSync(join(output, "submit-intent.json"), "{}");
				} else if (mode !== "forward-interrupted") t.mock.timers.tick(1);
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
		await assert.rejects(
			async () =>
				measurePreparedPreviewJobs({
					prepared,
					log: mode === "missing-log" ? undefined : log,
					stage: join(root, "stage"),
					workspace: root,
					env: {
						...p3Run,
						GH_TOKEN: "writer-only",
						GITHUB_TOKEN: "writer-only",
					},
					initialRelay,
					initialBatch:
						mode === "missing-batch" ? undefined : { publicKey, jobs },
					attempts: 2,
					check() {},
					assertMaterialsCurrent:
						mode === "missing-material-check"
							? undefined
							: () => {
									if (mode === "before-spawn") t.mock.timers.tick(1);
								},
					initialDeadline: end,
				}),
			mode === "before-spawn"
				? /PREVIEW_INITIAL_NETWORK_INVALID/
				: /PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/,
		);
		const stoppedBeforeStart = [
			"before-spawn",
			"later-job-swapped",
			"missing-batch",
			"missing-log",
			"missing-material-check",
			"reordered-jobs",
		].includes(mode);
		assert.equal(started, stoppedBeforeStart ? 0 : 1);
		if (["job-changed", "unsigned-exit"].includes(mode))
			assert.equal(received, undefined);
		const record = readFileSync(path, "utf8");
		assert.doesNotMatch(record, /passed|writer-only|unrecognized response/);
		if (mode.startsWith("readback")) {
			assert.equal(stopped, mode !== "readback");
			assert.match(record, /initial-model-egress unavailable/);
		}
		if (mode === "next-template")
			assert.match(record, /PREFLIGHT_RUNTIME_PROTOCOL_UNSUPPORTED/);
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
