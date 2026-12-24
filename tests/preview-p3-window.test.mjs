import assert from "node:assert/strict";
import child from "node:child_process";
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
	t.mock.timers.enable({ apis: ["Date"], now: end - 1 });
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
]) {
	test("initial preflight starts no new operation on " + mode, (t) => {
		const root = setup(t);
		const path = join(root, "preview.log");
		const log = openPreviewLog(path);
		t.after(() => closeSync(log));
		writeFileSync(log, "prior step\n");
		const { initialRelay, ...target } = initialTarget(end);
		const prepared = ["codex", "pi"].map((id) => {
			const file = join(root, id + ".json");
			writeFileSync(
				file,
				JSON.stringify({
					...job,
					...target,
					templateId: id,
					outputDirectory: join(root, id),
				}),
			);
			return file;
		});
		let started = 0;
		t.mock.method(child, "spawnSync", (_cmd, _args, options) => {
			assert.equal(options.timeout, 20 * 60_000);
			assert.equal(options.env.AGENT_INFRA_P3_INITIAL_WRITE_UNTIL, String(end));
			started++;
			if (mode === "timeout")
				return { status: null, error: { code: "ETIMEDOUT" } };
			if (mode === "unknown")
				return { status: 1, stderr: "unrecognized response" };
			if (mode === "unknown-submit")
				return {
					status: 1,
					stderr:
						"TEMPLATE_PREFLIGHT_FAILED stage=runtime-submit code=CONNECTION_ERROR\n",
				};
			if (mode === "intent") {
				const output = join(root, "codex-r1");
				mkdirSync(output);
				writeFileSync(join(output, "submit-intent.json"), "{}");
			} else if (mode !== "forward-interrupted") t.mock.timers.tick(1);
			if (mode === "next-template") return { status: 0 };
			return {
				status: 1,
				stderr:
					"TEMPLATE_PREFLIGHT_FAILED stage=port-forward code=PORT_FORWARD_FAILED\n",
			};
		});
		syncBuiltinESMExports();
		t.after(() => {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		});
		assert.throws(
			() =>
				measurePreparedPreviewJobs({
					prepared,
					log,
					stage: join(root, "stage"),
					workspace: root,
					env: p3Run,
					initialRelay,
					attempts: 2,
					check() {},
					assertMaterialsCurrent() {
						if (mode === "before-spawn") t.mock.timers.tick(1);
					},
					initialDeadline: end,
				}),
			["before-spawn", "next-template"].includes(mode)
				? /PREVIEW_INITIAL_NETWORK_INVALID/
				: /PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/,
		);
		assert.equal(started, mode === "before-spawn" ? 0 : 1);
		if (mode === "unknown-submit")
			assert.equal(
				readFileSync(path, "utf8"),
				"prior step\nmodel preflight codex attempt 1 failed\n" +
					"initial-model-egress unavailable\n" +
					"TEMPLATE_PREFLIGHT_FAILED stage=runtime-submit code=CONNECTION_ERROR\n",
			);
	});
}
