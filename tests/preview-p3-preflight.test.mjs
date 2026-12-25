import assert from "node:assert/strict";
import child from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
	pack,
	previewClaudePaseoBindingFromArchive,
	previewPaseoStdioBindingFromArchive,
	unpack,
} from "../deploy/ack/preflight-results.ts";
import {
	p3Application,
	p3Deadline,
} from "../deploy/ack/preview-p3-sequence.ts";
import {
	measurePreparedPreviewJobs,
	measurePreviewTemplatePreflight,
} from "../deploy/ack/preview-template-preflight.ts";
import { initialRelayBinding } from "../deploy/ack/template-model-egress.ts";
import { assertTemplateCapacityReceipt } from "../deploy/ack/template-validation.mjs";
import {
	initialPreviewInputs,
	initialTarget,
	p3AppSource,
	p3Run,
	validationContext,
} from "./support/p3-model-egress.mjs";
import {
	installation,
	installedArchive,
	ordinaryDeployment,
} from "./support/p3-ordinary-deploy.mjs";

const ids = ["codex", "claude", "opencode", "pi"];
const sdk = "paseo-sdk-pod";
const start = p3Deadline - 3 * 3600000;
const cutoff = start + 55 * 60000;
const source = resolve(import.meta.dirname, "..");
const decode = (bytes) => JSON.parse(Buffer.from(bytes, "base64"));
const digest = (id) =>
	"sha256:" + (id === "codex" ? "b" : String(ids.indexOf(id))).repeat(64);
const read = (file) => readFileSync(file, "utf8");
const row = (id, stage = "install") =>
	["outer", "inner", "intent", "host", "model", "terminal", "cleanup"].map(
		(phase) => [id, stage, phase],
	);
// Historical evidence is independent of the child. A new launch hits a
// failure-only IPC observer. The real CLI refusal is in ack-template-readiness.
async function fixture(t, { transports = {}, executor, fault, ordinary } = {}) {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "p3-batch-"));
	const localResults = fault?.kind === "local-results";
	const logFile = join(root, localResults ? "command.log" : "private.log");
	const log = openSync(logFile, localResults ? "ax" : "wx", 0o600);
	t.after(() => {
		closeSync(log);
		rmSync(root, { recursive: true, force: true });
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	const job = {
		...initialTarget(),
		kubeconfig: join(root, "synthetic-cluster"),
		imageDigest: digest("codex"),
		modelId: "test-model",
		modelOptionId: "test:model",
		reasoningLevel: "high",
		configurationRevision: "rev-1",
		runtimeConfigVersion: "v1",
		expectedResourceLimits: { cpu: "1", memory: "2Gi" },
		resourceProfileRef: "small",
		storageSize: "20Gi",
		storageClassName: "test-essd",
		placement: { nodeSelector: { type: "virtual-kubelet" } },
		codexSessionExecutor: executor,
	};
	if (ordinary) {
		job.validationContext = { ...validationContext, ...ordinary };
		job.initialRelay = initialRelayBinding(
			job,
			p3Run,
			"a".repeat(64),
			"b".repeat(64),
			p3Deadline,
		);
	}
	job.initialRelay.pendingAt = start - 1;
	const input = await initialPreviewInputs(root, job, transports);
	const workspace = join(root, "executor");
	mkdirSync(join(workspace, "deploy/ack"), { recursive: true, mode: 0o700 });
	symlinkSync(join(source, "packages"), join(workspace, "packages"));
	symlinkSync(
		join(import.meta.dirname, "support/p3-measurement.mjs"),
		join(workspace, "deploy/ack/template-model-preflight.mjs"),
	);
	const trace = join(workspace, "trace");
	writeFileSync(trace, "", { mode: 0o600 });
	const events = () =>
		read(trace)
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	let launches = 0;
	const originalFork = child.fork;
	t.mock.method(child, "fork", (path, ...args) => {
		assert.equal(
			path,
			join(workspace, "deploy/ack/template-model-preflight.mjs"),
		);
		launches++;
		return originalFork(path, ...args);
	});
	const state = {
		now: start,
		fault,
		revision: 1,
		reads: 0,
		events,
		log: () => read(logFile),
		input,
		check(expected) {
			const actual = events();
			assert.equal(
				launches,
				actual.filter((item) => item.phase === "outer").length,
			);
			assert.deepEqual(
				actual.map(({ templateId, stage, phase }) => [
					templateId,
					stage,
					phase,
				]),
				expected,
			);
			const seen = new Set();
			const records = state
				.log()
				.split("\n")
				.filter((line) => line.includes('{"scope":'))
				.map((line) => JSON.parse(line.slice(line.indexOf("{"))).scope);
			let operation;
			let writer;
			for (const { phase, id, run, attempt, templateId, stage } of actual) {
				assert.equal(attempt, "1");
				if (phase === "outer") {
					writer = run;
					if (stage === "install") assert.equal(run, p3Run.GITHUB_RUN_ID);
					continue;
				}
				assert.equal(run, writer);
				if (phase === "inner") {
					assert(id && !seen.has(id));
					seen.add(id);
					operation = id;
					const scope = records.shift();
					assert.equal(scope.runId, run);
					assert.equal(scope.attempt, attempt);
					assert.equal(scope.templateId, templateId);
					assert.equal(
						scope.executionSha256,
						createHash("sha256").update(id).digest("hex"),
					);
				}
				assert.equal(id, operation);
			}
			assert.equal(records.length, 0);
		},
	};
	t.mock.method(Date, "now", () => state.now);
	const originalSpawn = child.spawnSync;
	t.mock.method(child, "spawnSync", (cmd, args, options) => {
		if (state.command && (cmd === "git" || cmd === "kubectl"))
			return state.command(cmd, args, options);
		if (cmd === process.execPath) {
			launches++;
			assert.equal(
				args[0],
				join(
					state.checkout ?? workspace,
					"deploy/ack/template-model-preflight.mjs",
				),
			);
			const result = originalSpawn(cmd, args, options);
			if (result.status) assert.equal(result.stderr.toString(), "");
			state.onReturn?.();
			return result;
		}
		assert.equal(cmd, "helm");
		assert.equal(
			input.initialRelay,
			undefined,
			"install must not read the prior deployment",
		);
		const response = (value) => ({
			status: 0,
			stdout: Buffer.from(JSON.stringify(value)),
		});
		if (args.includes("list")) {
			state.reads++;
			state.onArchiveRead?.();
			return response(
				state.archive
					? [
							{
								name: "agent-infra",
								revision: state.revision,
								status: "deployed",
								namespace: job.namespace,
							},
						]
					: [],
			);
		}
		assert(args.includes("values"));
		const configuration = {
			api: {},
			worker: {
				"session-capacity.json": readFileSync(
					join(root, ".secrets/p3/config/worker/session-capacity.json"),
				).toString("base64"),
			},
		};
		const mounted = unpack(state.mounted ?? state.archive)[0].files;
		for (const [key, value] of Object.entries(mounted)) {
			const [role, name] = key.split("/");
			if (configuration[role]) configuration[role][name] = value;
		}
		state.installed = {
			previewSlot: { slot: "p3", sourceSha: p3Application, ...state.origin },
			postgres: {
				bootstrapInstallationId: job.validationContext.installationId,
			},
			configuration,
			deploymentPreflightResults: state.archive,
		};
		return response(state.installed);
	});
	syncBuiltinESMExports();
	const clock = () =>
		writeFileSync(
			join(workspace, "scenario.json"),
			JSON.stringify({ now: state.now, fault: state.fault }),
			{ mode: 0o600 },
		);
	Object.assign(input, {
		log,
		env: {
			...p3Run,
			GITHUB_WORKSPACE: workspace,
			AGENT_INFRA_SOURCE_WORKTREE: p3AppSource,
			...(localResults && { AGENT_INFRA_PREVIEW_LOG_FILE: logFile }),
		},
		assertMaterialsCurrent() {
			state.onMaterials?.();
			clock();
		},
	});
	state.prior = (selected) =>
		installedArchive(input, job.validationContext, transports, start, selected);
	state.run = async () => read(await measurePreviewTemplatePreflight(input));
	let run = 421;
	state.named = (id, archive) => {
		input.installedWithdrawalArchive = undefined;
		input.initialRelay = undefined;
		input.initialDeadline = undefined;
		input.work = mkdtempSync(join(root, "deployment-"));
		input.env.GITHUB_RUN_ID = String(++run);
		input.paseoStdioWriter = { runId: input.env.GITHUB_RUN_ID, attempt: "1" };
		input.assertCandidateCurrent = () => state.onCheck?.();
		state.archive = archive;
		state.revision = 1;
		const scope = {
			namespace: job.namespace,
			source: p3Application,
			validUntil: cutoff + 60000,
		};
		const target = {
			templateId: id,
			provider: id,
			namespaceUid: validationContext.namespaceUid,
			imageDigest: digest(id),
		};
		input.chart.values.paseoStdioSelection = { scope, target };
		input.chart.values.claudePaseoCandidate =
			id === "claude"
				? { ...scope, claudePaseo: { ...target, transport: sdk } }
				: undefined;
	};
	state.withdraw = (archive) => {
		input.work = mkdtempSync(join(root, "withdraw-"));
		input.installedWithdrawalArchive = archive;
		input.chart.values.paseoStdioSelection = undefined;
		input.chart.values.claudePaseoCandidate = undefined;
		input.assertCandidateCurrent = undefined;
		input.paseoStdioWriter = undefined;
		input.env.GITHUB_RUN_ID = String(++run);
	};
	return state;
}

for (const [name, transports] of [
	["Native", {}],
	["Codex SDK", { codex: sdk }],
]) {
	test(
		"p3 ordinary " +
			name +
			" reuses only the previous Apply through the deployment writer",
		async (t) => {
			const state = await fixture(t, { transports, ordinary: installation });
			const archive = state.prior();
			state.check([]);
			const previous = state.events();
			const originalLog = state.log();
			const [snapshot] = unpack(archive);
			const candidates = ids.map((id) =>
				decode(
					snapshot.files[
						"evidence/template-validation/" + id + "/candidate.json"
					],
				),
			);
			assert.deepEqual(
				candidates.map((c) => c.executionId),
				ids.map((id) => "prior-421-1-" + id),
			);
			assert.deepEqual(
				candidates.map((c) => c.validatedAt),
				ids.map((_, i) => start + i * 10000),
			);
			const changePi = (change) => {
				const altered = structuredClone(snapshot);
				altered.files["evidence/template-validation/pi/candidate.json"] =
					Buffer.from(JSON.stringify({ ...candidates[3], ...change })).toString(
						"base64",
					);
				return pack(altered, []);
			};
			const swapped = changePi({ modelId: "another" });
			state.now = cutoff - 1;
			const deploy = await ordinaryDeployment(t, state, archive);
			const expired = /VALIDATION_EXPIRED_OR_CLOCK_INVALID/;
			const mismatch = /PREVIEW_PREFLIGHT_ARCHIVE_MISMATCH/;
			const sequence = /PREVIEW_P3_SEQUENCE_UNVERIFIED/;
			const invalid = /PREVIEW_DEPLOY_INPUT_INVALID/;
			const approval = /PREVIEW_ORDINARY_DIFF_UNAVAILABLE/;
			const stop = /ISOLATED_HELM_STOP/;
			const stages = [
				"helm",
				"pending",
				"measure",
				"final",
				"changing",
				"helm-start",
				"reconcile",
			];
			async function verify(reason, change, through) {
				state.now = cutoff - 1;
				await assert.rejects(deploy(change), reason);
				assert.equal(state.result.passed, false);
				const reached = stages.slice(0, stages.indexOf(through) + 1);
				assert.deepEqual(state.steps, reached);
				assert.equal(state.consumed, reason === stop ? archive : undefined);
				assert.equal(
					state.reused,
					reached.includes("final") ? archive : undefined,
				);
				state.check([]);
				assert.deepEqual(state.events(), previous);
				assert.equal(state.mounted, archive);
				assert.equal(state.log(), originalLog);
			}
			// Exercise the real --set-file consumer and the writer's original
			// reconciliation after the intercepted Helm command has no answer.
			await verify(stop, {}, "reconcile");
			await verify(expired, { now: cutoff });
			await verify(expired, { now: start + 4000000 });
			await verify(expired, {
				archive: changePi({ validUntil: cutoff + 299999 }),
			});
			await verify(mismatch, { archive: undefined });
			for (const id of ids) {
				const incomplete = structuredClone(snapshot);
				delete incomplete.files[
					`evidence/template-validation/${id}/candidate.json`
				];
				await verify(/incomplete preflight results/, {
					archive: gzipSync(JSON.stringify([incomplete])).toString("base64"),
				});
			}
			await verify(mismatch, { origin: { runId: "419" } });
			await verify(mismatch, { revision: 2 });
			await verify(sequence, { status: { revision: "2" } });
			await verify(
				/PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/,
				{ archive: swapped },
				"measure",
			);
			const during = (reason, atMeasure) =>
				verify(reason, { atMeasure }, "measure");
			await during(expired, () => {
				state.now = cutoff;
			});
			await during(mismatch, () => {
				state.archive = swapped;
			});
			await during(mismatch, () => {
				state.revision++;
			});
			await during(/read unavailable/, () => {
				state.onArchiveRead = () => {
					throw new Error("read unavailable");
				};
			});
			await during(sequence, (args) => {
				args.ordinary = undefined;
			});
			await verify(
				mismatch,
				{ afterMeasure: (file) => writeFileSync(file, swapped) },
				"final",
			);
			for (const [role, key] of [
				["api", "template-validation-pi.json"],
				["worker", "execution-capacity-profiles.json"],
				["worker", "session-capacity.json"],
			]) {
				const atMarker = (phase) => {
					if (phase !== "helm-start") return;
					const values = JSON.parse(read(state.generated));
					values.configuration[role][key] = "e30=";
					writeFileSync(state.generated, JSON.stringify(values));
				};
				await verify(mismatch, { atMarker }, "reconcile");
			}
			await verify(
				expired,
				{
					atMarker(phase) {
						if (phase === "helm-start") state.now = cutoff;
					},
				},
				"reconcile",
			);
			if (name === "Native") {
				await verify(invalid, { binding: { p3Stage: undefined } });
				await verify(invalid, { binding: { p3Stage: "claude" } });
				await verify(invalid, { binding: { sourceIdentity: undefined } });
				await verify(
					/PREVIEW_HELM_TARGET_CHANGED/,
					{
						atHelm(input) {
							input.ordinary = undefined;
						},
					},
					"pending",
				);
				await verify(approval, { expiresAt: cutoff - 1 });
				await verify(
					approval,
					{
						now: cutoff - 2,
						expiresAt: cutoff - 1,
						atMeasure() {
							state.now++;
						},
					},
					"measure",
				);
				await verify(sequence, { installationId: installation.namespaceUid });
				await verify(sequence, { binding: { previousAttempt: 2 } });
				await during(sequence, () => {
					state.status.runId = "423";
				});
				await during(/material unavailable/, () => {
					state.checkMaterials = () => {
						throw new Error("material unavailable");
					};
				});
				await verify(
					mismatch,
					{
						atHelm({ slot }) {
							writeFileSync(
								join(
									slot.laneRoot,
									".secrets/p3/config/worker/session-capacity.json",
								),
								"{}",
							);
						},
					},
					"helm",
				);
				// This receiver fault only fires after actual IPC. It must never
				// fire here, even with attempts=2 and no receipt for a new attempt.
				const fault = { template: "codex", stage: "ordinary", kind: "lost" };
				await verify(expired, { now: cutoff, fault });
				await verify(
					mismatch,
					{
						fault,
						atMeasure() {
							state.archive = undefined;
						},
					},
					"measure",
				);
			}
		},
	);
}

// Calibrate the same loss hook separately on the unprotected scheduler.
// The p3 assertions above all go through the full deploy and Helm writers.
test("a separate p2 scheduler control counts both attempts when the model IPC acknowledgement is lost", async (t) => {
	const state = await fixture(t, {
		fault: { template: "codex", stage: "ordinary", kind: "lost" },
	});
	const { work: stage, env, assertMaterialsCurrent } = state.input;
	const file = join(stage, "control.json");
	writeFileSync(
		file,
		JSON.stringify({
			namespace: "agent-infra-preview-p2",
			templateId: "codex",
			sourceCommit: p3Application,
			imageDigest: digest("codex"),
			configurationRevision: "rev-1",
			outputDirectory: join(stage, "control"),
		}),
	);
	assert.throws(
		() =>
			measurePreparedPreviewJobs({
				prepared: [file],
				stage,
				workspace: env.GITHUB_WORKSPACE,
				env,
				assertMaterialsCurrent,
				attempts: 2,
				check() {},
			}),
		/PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/,
	);
	const events = state.events();
	const steps = row("codex", "ordinary").slice(0, 5);
	assert.deepEqual(
		events.map(({ templateId, stage, phase }) => [templateId, stage, phase]),
		[...steps, ...steps],
	);
	for (const start of [0, 5]) {
		const original = events[start + 1].id;
		assert(
			original &&
				events.slice(start + 1, start + 5).every((e) => e.id === original),
		);
	}
	assert.notEqual(events[1].id, events[6].id);
});

test("p3 first install rejects Claude SDK at the four-template rule before either process or any receiver", async (t) => {
	const state = await fixture(t, { transports: { codex: sdk, claude: sdk } });
	await assert.rejects(state.run, /CLAUDE_SDK_SINGLE_AGENT_ONLY/);
	assert.equal(state.input.initialRelay.runId, "421");
	assert.equal(state.input.initialRelay.attempt, "1");
	assert.equal(state.log(), "");
	state.check([]);
});

for (const kind of ["no-answer", "empty-exit"]) {
	test(
		"p3 first install ignores old results and stops on the first unconfirmed child: " +
			kind,
		async (t) => {
			const state = await fixture(t, {
				transports: { codex: sdk },
				fault: { kind },
			});
			state.archive = state.prior();
			state.now = cutoff - 1;
			await assert.rejects(state.run, /PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/);
			assert.equal(state.reads, 0);
			const original = state.log();
			assert.match(original, /run=421\/1 measure=/);
			assert.match(original, /"submitted":"unknown"/);
			assert.doesNotMatch(original, /"completed"|passed|attempt 2/);
			if (kind === "empty-exit")
				assert.match(original, /TEMPLATE_PREFLIGHT_BINDING_INVALID/);
			await assert.rejects(state.run, { code: "EEXIST" });
			assert.equal(state.log(), original);
			state.check(row("codex").slice(0, 3));
		},
	);
}

for (const change of [
	"intact",
	"session",
	"reply",
	"pair",
	"missing",
	"storage",
	"cleanup",
]) {
	test(
		"p3 original result files cannot advance an unconfirmed batch: " + change,
		async (t) => {
			const state = await fixture(t, {
				transports: { codex: sdk },
				fault: { kind: "local-results", change },
			});
			await assert.rejects(state.run, /PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/);
			const original = state.log();
			const local = original
				.split("\n")
				.find((line) => line.startsWith("initial-local "));
			const intent = JSON.parse(
				original.split("initial-model-egress ")[1].split("\n")[0],
			);
			assert.equal(intent.submitted, "unknown");
			assert(
				local.startsWith(
					"initial-local executionSha256=" + intent.scope.executionSha256 + " ",
				),
			);
			if (change === "intact" || change === "cleanup") {
				const hashes = JSON.parse(local.slice(local.indexOf("{")));
				assert.equal(hashes.intentSha256, intent.scope.intentSha256);
				const before = original
					.split("\n")
					.find((line) => line.includes(" before-projection "));
				assert.deepEqual(JSON.parse(before.split(" before-projection ")[1]), {
					intentSha256: hashes.intentSha256,
					checkpointSha256: hashes.checkpointSha256,
					rawSha256: hashes.rawSha256,
				});
				const observations = original
					.split("\n")
					.filter((line) => line.includes(" runtime "))
					.map((line) => {
						assert(
							line.includes("executionSha256=" + intent.scope.executionSha256),
						);
						const item = JSON.parse(line.split(" runtime ")[1]);
						assert.equal(item.intentSha256, hashes.intentSha256);
						return item;
					});
				assert.equal(observations[0].responseSha256, hashes.checkpointSha256);
				assert.equal(observations[1].terminal, "completed");
				assert.equal(observations[2].source, "journal");
				assert.deepEqual(observations[2].usage, { outputTokens: 0 });
				assert(
					original.indexOf(" runtime ") <
						original.indexOf(" before-projection "),
				);
				assert(
					original.indexOf(" before-projection ") <
						original.indexOf("initial-local "),
				);
				const dir = join(
					state.input.work,
					"preview-template-preflight-p3/evidence",
				);
				const runs = readdirSync(dir).filter((name) =>
					name.startsWith("template-run-"),
				);
				assert.equal(runs.length, 1);
				for (const [key, file] of Object.entries({
					intent: "submit-intent.json",
					checkpoint: "in-flight.json",
					raw: "template-model-preflight.receipt.json",
					candidate: "template-validation-codex.candidate.json",
					preflight: "template-model-validation.receipt.json",
					capacity: "runtime-capacity.receipt.json",
				})) {
					const bytes = readFileSync(join(dir, runs[0], "codex-r1", file));
					assert.equal(
						hashes[key + "Sha256"],
						createHash("sha256").update(bytes).digest("hex"),
					);
				}
			} else assert(local.endsWith(" unavailable"));
			assert.equal(
				intent.cleanup.states.Pod,
				change === "cleanup" ? "cleanup-unverified" : "deleted",
			);
			assert.doesNotMatch(
				original,
				/fixture-session|fixture-operation|passed|attempt 2/,
			);
			await assert.rejects(state.run, { code: "EEXIST" });
			assert.equal(state.log(), original);
			const invalid = change === "session" || change === "reply";
			state.check([
				...row("codex").slice(0, 3),
				["codex", "install", invalid ? "invalid-tuple" : "local-tuple"],
			]);
		},
	);
}

test("p3 named use requires the four originals and cannot proceed from an unconfirmed child", async (t) => {
	const state = await fixture(t, { fault: { kind: "empty-exit" } });
	const original = state.prior();
	const expected = [];
	for (const id of ids) {
		state.now = cutoff - 1;
		state.named(id, original);
		await assert.rejects(state.run, /PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/);
		expected.push(...row(id, id === "claude" ? "sdk" : "stdio").slice(0, 3));
		state.check(expected);
		assert.match(state.log(), /"submitted":"unknown"/);
		assert.doesNotMatch(state.log(), /"completed"|passed|attempt 2/);
		await assert.rejects(state.run, { code: "EEXIST" });
		state.now = cutoff;
		state.named(id, original);
		await assert.rejects(
			state.run,
			/PREVIEW_PREFLIGHT_MEASUREMENT_FAILED|VALIDATION_EXPIRED_OR_CLOCK_INVALID/,
		);
		state.check(expected);
	}
});

test("p3 same-version withdrawal matches the installed candidate without applying the adoption clock", async (t) => {
	const state = await fixture(t);
	const original = state.prior();
	for (const id of ids) {
		state.named(id, original);
		const selected = state.prior(id);
		assert.equal(
			decode(previewPaseoStdioBindingFromArchive(selected)).target.templateId,
			id,
		);
		assert.equal(
			Boolean(previewClaudePaseoBindingFromArchive(selected)),
			id === "claude",
		);
		state.now = cutoff + 61 * 60000;
		state.archive = selected;
		state.withdraw("");
		await assert.rejects(state.run, /PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/);
		state.withdraw(original);
		await assert.rejects(state.run, /PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/);
		state.withdraw(selected);
		const removed = await state.run();
		assert.equal(previewPaseoStdioBindingFromArchive(removed), undefined);
		assert.equal(previewClaudePaseoBindingFromArchive(removed), undefined);
		const [retained] = unpack(removed);
		for (const [key, bytes] of Object.entries(unpack(original)[0].files))
			assert.equal(retained.files[key], bytes);
		state.check([]);
	}
});

test("p3 Native Codex executor must use the complete approved image, even if the digest is cached", async (t) => {
	const executor = {
		resources: {
			requests: { cpu: "250m", memory: "256Mi" },
			limits: { cpu: "1", memory: "512Mi" },
		},
		tmpSizeLimit: "128Mi",
		placement: { architecture: "amd64" },
	};
	const state = await fixture(t, { executor });
	const { input } = state;
	const { namespace } = validationContext;
	const images = ids.map(
		(id) =>
			"registry.example.test/project/agent-infra/preview/p3/agent-runtime-" +
			id +
			"@" +
			digest(id),
	);
	const entries = Object.fromEntries(
		images.map((image, i) => ["imc-" + i, [image]]),
	);
	const policy = {
		kind: "ValidatingAdmissionPolicy",
		metadata: {
			name: namespace + "-session-image-cache",
			labels: { "app.kubernetes.io/name": "agent-infra" },
		},
		spec: {
			matchConstraints: {
				namespaceSelector: {
					matchLabels: { "kubernetes.io/metadata.name": namespace },
				},
			},
			variables: [{ name: "caches", expression: JSON.stringify(entries) }],
		},
	};
	const items = Object.entries(entries).map(([imageCacheId, images]) => ({
		metadata: {
			labels: {
				"agent-infra.agora.io/cache-owner": "agent-infra-release-cache-v1",
			},
		},
		spec: { images },
		status: { imageCacheId, phase: "Ready" },
	}));
	const original = input.kube;
	let live;
	input.kube = (args) => {
		if (args[1] === "validatingadmissionpolicy")
			return live ? JSON.stringify(live) : "";
		if (args[1] === "imagecaches.eci.alibabacloud.com")
			return JSON.stringify({ items });
		return original(args);
	};
	input.env.ACK_IMAGE_CACHE_REQUIRED = "true";
	await assert.rejects(state.run, /PREVIEW_PREFLIGHT_CACHE_POLICY_MISSING/);
	input.env.ACK_IMAGE_CACHE_REQUIRED = "false";
	await assert.rejects(state.run, /PREVIEW_RENDER_REGISTRY_INVALID/);
	live = policy;
	await assert.rejects(state.run, /PREVIEW_PREFLIGHT_CACHE_NOT_READY/);
	input.chart.documents.push(policy);
	live = {
		...policy,
		metadata: { ...policy.metadata, deletionTimestamp: "deleting" },
	};
	await assert.rejects(state.run, /PREVIEW_PREFLIGHT_CACHE_NOT_READY/);
	live = undefined;
	await assert.rejects(state.run, /PREVIEW_PREFLIGHT_CACHE_NOT_READY/);
	state.check([]);
});

for (const [kind, expected] of [
	["resource", /CAPACITY_RESOURCE_HASH_MISMATCH/],
	["storage", /CAPACITY_STORAGE_CLASS_DRIFT/],
]) {
	test(
		"p3 rejects an archived Codex SDK " +
			kind +
			" mismatch against the deployment policy",
		async (t) => {
			const state = await fixture(t, {
				transports: { codex: sdk },
				ordinary: installation,
			});
			const [snapshot] = unpack(state.prior());
			const profileKey = "worker/execution-capacity-profiles.json";
			const profiles = decode(snapshot.files[profileKey]);
			const profile = profiles.profiles.find(
				(item) => item.imageDigest === digest("codex"),
			);
			const key =
				"evidence/capacity/" + profile.conformanceEvidenceHash + ".json";
			const receipt = decode(snapshot.files[key]);
			const preflight = decode(
				snapshot.files["evidence/template-validation/codex/preflight.json"],
			);
			const policy = JSON.parse(
				read(
					join(
						state.input.slot.laneRoot,
						".secrets/p3/config/worker/session-capacity.json",
					),
				),
			);
			assert.throws(
				() =>
					assertTemplateCapacityReceipt(
						receipt,
						preflight,
						preflight,
						p3Application,
						undefined,
					),
				/RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/,
			);
			assertTemplateCapacityReceipt(
				receipt,
				preflight,
				preflight,
				p3Application,
				undefined,
				policy,
			);
			// Keep the archive internally consistent. Only the deployment-owned
			// policy can distinguish the changed measurement from the original.
			if (kind === "storage") receipt.storageClassName = "different";
			else receipt.resourceConfigurationHash = "0".repeat(64);
			const changed = Buffer.from(JSON.stringify(receipt));
			delete snapshot.files[key];
			profile.conformanceEvidenceHash = createHash("sha256")
				.update(changed)
				.digest("hex");
			snapshot.files[
				"evidence/capacity/" + profile.conformanceEvidenceHash + ".json"
			] = changed.toString("base64");
			snapshot.files[profileKey] = Buffer.from(
				JSON.stringify(profiles),
			).toString("base64");
			state.now = cutoff - 1;
			const deploy = await ordinaryDeployment(t, state, pack(snapshot, []));
			await assert.rejects(deploy({}), expected);
			assert.deepEqual(state.steps, ["helm", "pending", "measure"]);
			state.check([]);
		},
	);
}

test("p3 rechecks scope and archive before a named start and never starts Claude stdio after an unknown companion", async (t) => {
	const state = await fixture(t);
	const original = state.prior();
	const [snapshot] = unpack(original);
	state.now = cutoff - 1;
	state.named("codex", undefined);
	await assert.rejects(state.run, /PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/);
	state.named("pi", pack({ ...snapshot, source: "e".repeat(40) }, []));
	await assert.rejects(
		state.run,
		/PREVIEW_PREFLIGHT_ARCHIVE_MISMATCH|PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/,
	);
	const files = { ...snapshot.files };
	files["evidence/template-validation/opencode/preflight.json"] =
		files["evidence/template-validation/pi/preflight.json"];
	state.named("claude", pack({ ...snapshot, files }, []));
	await assert.rejects(state.run, /PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/);
	state.named("opencode", original);
	state.input.chart.values.paseoStdioSelection.scope.validUntil = state.now;
	await assert.rejects(state.run, /VALIDATION_EXPIRED_OR_CLOCK_INVALID/);
	state.named("pi", original);
	state.onMaterials = () => {
		state.archive = pack({ ...snapshot, files }, []);
	};
	await assert.rejects(state.run, /PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/);
	state.named("codex", original);
	state.onMaterials = () => state.revision++;
	await assert.rejects(state.run, /PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/);
	state.named("pi", original);
	state.onMaterials = () => {
		state.now = cutoff;
	};
	await assert.rejects(state.run, /VALIDATION_EXPIRED_OR_CLOCK_INVALID/);
	state.onMaterials = undefined;
	state.named("opencode", original);
	state.now = cutoff + 3600000;
	await assert.rejects(state.run, /PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/);
	state.check([]);
	state.named("claude", original);
	state.now = cutoff - 1;
	state.onReturn = () => {
		state.now = cutoff;
	};
	await assert.rejects(state.run, /PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/);
	assert.equal(state.now, cutoff);
	assert.match(state.log(), /claude-paseo .*"submitted":"unknown"/);
	assert.doesNotMatch(state.log(), /paseo-stdio/);
	await assert.rejects(state.run, { code: "EEXIST" });
	state.check(row("claude", "sdk").slice(0, 3));
});

for (const stop of ["expired", "withdrawn"]) {
	test("p3 does not launch the first template when " + stop, async (t) => {
		const state = await fixture(t);
		state.onMaterials = () => {
			if (stop === "expired") state.now = p3Deadline;
			else throw Error("synthetic authorization withdrawn");
		};
		await assert.rejects(
			state.run,
			stop === "expired"
				? /PREVIEW_INITIAL_NETWORK_INVALID/
				: /synthetic authorization withdrawn/,
		);
		state.check([]);
	});
}
