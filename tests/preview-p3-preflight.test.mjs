import assert from "node:assert/strict";
import child from "node:child_process";
import { createHash } from "node:crypto";
import nativeFs, {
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
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import zlib, { gzipSync } from "node:zlib";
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
import {
	initialRelayBinding,
	namedPreflightWindow,
} from "../deploy/ack/template-model-egress.ts";
import { assertTemplateCapacityReceipt } from "../deploy/ack/template-validation.mjs";
import { adoptTemplateValidationV2 } from "../packages/model-catalog/dist/index.mjs";
import {
	fixedP3App,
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
// Historical evidence is independent of the child. The named V4 tests
// select the actual CLI instead of the failure-only IPC observer.
async function fixture(
	t,
	{ transports = {}, executor, fault, ordinary, namedV4 } = {},
) {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "p3-batch-"));
	const localResults = namedV4 || fault?.kind === "local-results";
	const logFile = join(root, localResults ? "command.log" : "private.log");
	const log = openSync(logFile, localResults ? "ax" : "wx", 0o600);
	t.after(() => {
		closeSync(log);
		rmSync(root, { recursive: true, force: true });
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	const app = namedV4 && (await fixedP3App(root));
	if (namedV4 && !app)
		return t.skip("fixed p3 App source absent from shallow checkout");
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
			join(
				namedV4 ? source : workspace,
				"deploy/ack/template-model-preflight.mjs",
			),
		);
		launches++;
		const proc = originalFork(path, ...args);
		proc.once("close", () => state.onReturn?.());
		return proc;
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
		state.onValuesRead?.();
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
		assertMaterialsCurrent(file) {
			state.onMaterials?.(file);
			clock();
		},
	});
	state.prior = (selected, validatedAt = start) =>
		installedArchive(
			input,
			job.validationContext,
			transports,
			validatedAt,
			selected,
		);
	state.run = async () => read(await measurePreviewTemplatePreflight(input));
	let run = 421;
	state.named = (id, archive, validUntil = cutoff + 60000) => {
		input.installedWithdrawalArchive = undefined;
		input.initialRelay = undefined;
		input.initialDeadline = undefined;
		input.work = namedV4 ? root : mkdtempSync(join(root, "deployment-"));
		input.env.GITHUB_RUN_ID = String(++run);
		input.paseoStdioWriter = { runId: input.env.GITHUB_RUN_ID, attempt: "1" };
		input.assertCandidateCurrent = () => state.onCheck?.();
		state.archive = archive;
		state.revision = 1;
		const scope = {
			namespace: job.namespace,
			source: p3Application,
			validUntil,
		};
		const target = {
			templateId: id,
			provider: id,
			namespaceUid: job.validationContext.namespaceUid,
			imageDigest: digest(id),
		};
		input.chart.values.paseoStdioSelection = { scope, target };
		input.chart.values.claudePaseoCandidate =
			id === "claude"
				? { ...scope, claudePaseo: { ...target, transport: sdk } }
				: undefined;
	};
	if (namedV4) {
		const version = "44444444-4444-4444-8444-444444444444";
		const metadata = {
			schemaVersion: 1,
			slot: "p3",
			namespace: job.namespace,
			namespaceUid: job.validationContext.namespaceUid,
			installationId: job.validationContext.installationId,
		};
		const save = (name, value) =>
			writeFileSync(
				join(root, "environments/p3", name),
				JSON.stringify({ ...metadata, ...value }),
				{ flag: "wx", mode: 0o600 },
			);
		save("configuration-version.json", { version });
		save("deploy-materials.json", {
			version: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
			files: { "material/relay-key": "text" },
		});
		Object.assign(input.env, {
			GITHUB_WORKSPACE: source,
			AGENT_INFRA_SOURCE_WORKTREE: app,
			AGENT_INFRA_PREFLIGHT_PORT: "35009",
			AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE: join(
				root,
				".secrets/p3/evidence.json",
			),
			PREVIEW_CONFIGURATION_VERSION: version,
			NODE_OPTIONS:
				"--import=" +
				new URL("./support/p3-initial-results.mjs", import.meta.url).href,
			TMPDIR: root,
			PATH: process.env.PATH,
		});
	}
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

// Build each synthetic installation once. Only its reviewed adoption
// window changes between successive reads; no one re-measures the four.
const firstValidatedAt = p3Deadline + 60_000;
const namedAt = firstValidatedAt + 60_000;
const earliest = firstValidatedAt + 55 * 60_000;
const expiredWindow = "VALIDATION_EXPIRED_OR_CLOCK_INVALID";
const missingPair = "PREVIEW_P3_SEQUENCE_UNVERIFIED";

function watchPreparation(t, state, onOpen) {
	const opens = [];
	const originalOpen = fs.open;
	t.mock.method(fs, "open", (file, ...args) => {
		if (
			file === join(state.input.slot.laneRoot, ".secrets/p3/material/relay-key")
		) {
			opens.push(file);
			onOpen?.();
		}
		return originalOpen(file, ...args);
	});
	t.mock.method(child, "execFileSync", () =>
		assert.fail("A missing delivery cannot trigger a public read or checkout"),
	);
	syncBuiltinESMExports();
	return opens;
}

for (const [label, transports] of [
	["Codex SDK", { codex: sdk }],
	["three SDKs", { codex: sdk, opencode: sdk, pi: sdk }],
]) {
	test(
		"p3 named window checks the original batch before prepare, " + label,
		async (t) => {
			const state = await fixture(t, { transports, ordinary: installation });
			const original = state.prior(undefined, firstValidatedAt);
			const { files } = unpack(original)[0];
			for (const [index, id] of ids.entries()) {
				const prefix = "evidence/template-validation/" + id;
				assert.equal(
					decode(files[prefix + "/candidate.json"]).validatedAt,
					firstValidatedAt + 10_000 * index,
				);
				assert.equal(
					decode(files[prefix + "/preflight.json"]).transport,
					transports[id],
				);
			}
			assert.equal(earliest - namedAt, 3_240_000);
			const opens = watchPreparation(t, state);
			let activated = 0;
			state.onMaterials = () => activated++;
			async function verify(id, message, until, onSecondRead, companionUntil) {
				const before = state.reads;
				state.now = namedAt;
				state.named(id, original, until);
				if (companionUntil)
					state.input.chart.values.claudePaseoCandidate.validUntil =
						companionUntil;
				state.onArchiveRead = () => {
					if (state.reads === before + 2) onSecondRead?.();
				};
				await assert.rejects(state.run, { message });
				assert.equal(state.reads, before + 2);
				assert.equal(state.archive, original);
				const log = state.log();
				await assert.rejects(state.run, { code: "EEXIST" });
				assert.equal(state.log(), log);
				assert.equal(state.reads, before + 2);
				assert.equal(activated, 0);
				assert.equal(opens.length, 0);
				state.check([]);
			}
			await verify("codex", expiredWindow, earliest + 60_000, () => {
				state.now = earliest;
			});
			await verify("pi", expiredWindow, namedAt + 1, () => {
				state.now++;
			});
			await verify(
				"claude",
				expiredWindow,
				earliest,
				() => {
					state.now++;
				},
				namedAt + 1,
			);
			await verify(
				"opencode",
				"PREVIEW_PREFLIGHT_MEASUREMENT_FAILED",
				earliest,
				() => {
					state.revision++;
				},
			);
			await verify("codex", missingPair, earliest + 60_000);
			await verify("claude", missingPair, earliest + 60_000);
		},
	);
}

// Create a distinct synthetic revision in which Pi finished last but its
// issuer reported the shortest lifetime. Keep its V2 adoption consistent.
test("p3 named window uses an earlier validUntil from the fourth record", async (t) => {
	const state = await fixture(t, {
		transports: { codex: sdk },
		ordinary: installation,
	});
	const [snapshot] = unpack(state.prior(undefined, firstValidatedAt));
	const { files } = snapshot;
	const name = "api/template-validation-pi.json";
	const { adoption, candidate } = decode(files[name]);
	const bound = earliest - 120_000;
	candidate.validUntil = bound + 300_000;
	const bytes = Buffer.from(JSON.stringify(candidate));
	files["evidence/template-validation/pi/candidate.json"] =
		bytes.toString("base64");
	files[name] = Buffer.from(
		JSON.stringify(
			adoptTemplateValidationV2({
				candidate,
				context: adoption.target,
				adoptedAt: adoption.adoptedAt,
				candidateFileSha256: createHash("sha256").update(bytes).digest("hex"),
				preflightFileSha256: adoption.provenance.preflightFileSha256,
			}),
		),
	).toString("base64");
	const original = pack(snapshot, []);
	const opens = watchPreparation(t, state);
	for (const [now, message] of [
		[bound - 1, missingPair],
		[bound, expiredWindow],
	]) {
		state.now = namedAt;
		state.named("opencode", original, earliest);
		const before = state.reads;
		state.onArchiveRead = () => {
			if (state.reads === before + 2) state.now = now;
		};
		await assert.rejects(state.run, { message });
		assert.equal(state.reads, before + 2);
		assert.equal(state.archive, original);
	}
	assert.equal(opens.length, 0);
	state.check([]);
});

test("p3 named window rejects drift in the private handoff and cannot renew a deadline", (t) => {
	let now = start + 60_000;
	t.mock.method(Date, "now", () => now);
	const until = now + 30_000;
	const candidate = {
		provider: "claude",
		sourceCommit: p3Application,
		sha256: "a".repeat(64),
		validUntil: until,
	};
	const job = {
		namespace: validationContext.namespace,
		sourceCommit: p3Application,
		templateId: "claude",
		transport: sdk,
		paseoStdioCandidate: candidate,
	};
	const relay = {
		runId: p3Run.GITHUB_RUN_ID,
		attempt: "1",
		startedAt: now,
		deadline: until,
	};
	const receive = (change) =>
		namedPreflightWindow(job, { ...relay, ...change }, p3Run);
	const window = receive({});
	for (const change of [
		{ runId: "991" },
		{ attempt: "2" },
		{ deadline: until + 1 },
		{ startedAt: now + 1 },
		{ pair: { reviewId: "b".repeat(64) } },
	])
		assert.throws(() => receive(change), /PREFLIGHT_NETWORK_DRIFT/);
	now = until - 1;
	window.check();
	now++;
	assert.throws(window.check, /PREFLIGHT_NETWORK_DRIFT/);
});

test("p3 named window expires during preparation before material activation", async (t) => {
	const state = await fixture(t, { transports: { codex: sdk } });
	const original = state.prior();
	state.now = start + 60_000;
	const deadline = state.now + 2000;
	state.named("claude", original, cutoff);
	state.input.chart.values.claudePaseoCandidate.validUntil = deadline;
	let activated = 0;
	state.onMaterials = () => activated++;
	const opens = watchPreparation(t, state, () => {
		state.now = deadline;
	});
	await assert.rejects(state.run, { message: expiredWindow });
	assert.equal(state.reads, 2);
	assert.equal(opens.length, 1);
	assert.equal(activated, 0);
	state.check([]);
});

test("p3 named window withdrawal needs its own delivery even after adoption expired", async (t) => {
	const state = await fixture(t, {
		transports: { codex: sdk },
		ordinary: installation,
	});
	const opens = watchPreparation(t, state);
	state.now = namedAt;
	state.named("pi", undefined, earliest);
	const selected = state.prior("pi", firstValidatedAt);
	state.archive = selected;
	state.now = earliest + 1;
	state.withdraw(selected);
	await assert.rejects(state.run, { message: missingPair });
	assert.equal(state.reads, 1);
	assert.equal(opens.length, 0);
	assert.equal(state.archive, selected);
	state.check([]);
});

for (const point of ["credential", "forward", "sign"]) {
	test(
		"p3 named window closes at " + point + " before a new operation",
		async (t) => {
			const state = await fixture(t, {
				namedV4: true,
				transports: { codex: sdk },
			});
			if (!state) return;
			const root = state.input.work;
			const original = state.prior();
			state.now = start + 60_000;
			const until = state.now + 30_000;
			state.named("claude", original, until);
			writeFileSync(
				join(root, "scene"),
				JSON.stringify({
					ordinary: { sdk: true },
					trial: "projection",
					now: state.now,
					expireNamed: point,
				}),
				{ mode: 0o600, flag: "wx" },
			);
			const stage = join(root, "preview-template-preflight-p3");
			const trace = () =>
				read(join(root, "trace"))
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
			await assert.rejects(state.run, {
				message: "PREVIEW_PREFLIGHT_MEASUREMENT_FAILED",
			});
			const job = JSON.parse(read(join(stage, "claude-paseo/claude-r1.json")));
			assert.equal(job.initialRelay.deadline, until);
			const events = trace();
			const count = (step) => events.filter((row) => row.step === step).length;
			const runner = point !== "credential";
			assert.deepEqual(
				events
					.filter((row) => row.step === "at-deadline")
					.map((row) => row.point),
				[point],
			);
			assert.equal(count("outer"), 1);
			assert.equal(count("inner"), Number(runner));
			assert.equal(count("forward"), Number(runner));
			assert.equal(count("credential-read"), Number(runner));
			assert.equal(count("signer-read"), Number(point === "sign"));
			for (const step of [
				"sign",
				"intent",
				"material",
				"key",
				"host",
				"upstream",
				"model",
			])
				assert.equal(count(step), 0, step);
			for (const step of ["create", "delete", "retired"])
				assert.equal(count(step), runner ? 5 : 0, step);
			assert(!readdirSync(job.outputDirectory).includes("submit-intent.json"));
			assert(!readdirSync(stage).includes("paseo-stdio"));
			assert(!readdirSync(stage).includes("preflight-results"));
			const log = state.log();
			assert.match(log, /stage=input-preparation code=PREFLIGHT_NETWORK_DRIFT/);
			await assert.rejects(state.run, { code: "EEXIST" });
			assert.equal(state.log(), log);
			assert.deepEqual(trace(), events);
			t.diagnostic(events.map((row) => row.step).join(" "));
		},
	);
}

// Observe only the protected synchronous opens, not the fixture's reads
// while it is constructing a synthetic Helm response.
function watchReuseOpens(t, observe) {
	const open = nativeFs.openSync;
	t.mock.method(nativeFs, "openSync", (file, flags, ...args) => {
		const fd = open(file, flags, ...args);
		if (flags & nativeFs.constants.O_NOFOLLOW) observe(file);
		return fd;
	});
	syncBuiltinESMExports();
}

test("p3 reuse clock stops the next archive or capacity read and checks the last byte", async (t) => {
	const state = await fixture(t, {
		transports: { codex: sdk },
		ordinary: installation,
	});
	const original = state.prior(undefined, firstValidatedAt);
	const capacity = join(
		state.input.slot.laneRoot,
		".secrets/p3/config/worker/session-capacity.json",
	);
	const steps = ["candidate", "list", "values", "capacity"];
	let events;
	let stop;
	const tick = (step) => {
		if (!events) return;
		events.push(step);
		if (step === stop) state.now = earliest;
	};
	state.onCheck = () => {
		events = [];
		tick("candidate");
	};
	state.onArchiveRead = () => tick("list");
	state.onValuesRead = () => tick("values");
	watchReuseOpens(t, (file) => {
		if (file === capacity) tick("capacity");
	});
	for (const [index, point] of steps.entries()) {
		const before = state.reads;
		stop = point;
		events = undefined;
		state.now = earliest - 1;
		state.named("opencode", original, earliest + 60_000);
		await assert.rejects(state.run, { message: expiredWindow });
		assert.deepEqual(events, steps.slice(0, index + 1));
		assert.equal(state.reads, before + (point === "candidate" ? 1 : 2));
		const stage = join(state.input.work, "preview-template-preflight-p3");
		assert(!readdirSync(stage).includes("paseo-stdio"));
		assert.equal(state.archive, original);
		state.check([]);
	}
});

test("p3 reuse clock also stops an ordinary reread inside the pinned archive", async (t) => {
	const state = await fixture(t, { ordinary: installation });
	state.now = cutoff - 1;
	const deploy = await ordinaryDeployment(t, state, state.prior());
	const reads = [];
	let measuring = false;
	watchReuseOpens(t, (file) => {
		if (measuring && basename(file) === "session-capacity.json")
			reads.push("capacity");
	});
	await assert.rejects(
		deploy({
			atMeasure() {
				measuring = true;
				let lists = 0;
				state.onArchiveRead = () => {
					reads.push("list");
					if (++lists === 2) state.now = cutoff;
				};
				state.onValuesRead = () => reads.push("values");
			},
		}),
		{ message: expiredWindow },
	);
	assert.deepEqual(reads, ["list", "values", "capacity", "list"]);
	assert.deepEqual(state.steps, ["helm", "pending", "measure"]);
	assert.equal(state.reused, undefined);
	assert.equal(state.consumed, undefined);
	state.check([]);
});

// The existing release tuple and four installed results are inputs, never
// launched here. Only the named child gets the fixture Host and SDK peer.
// Use the existing Host's reply and renewal markers. The named issuer
// supplies 30 s from the intent. Moving to +15 s there leaves exactly
// one full renewal at +15 s, or one millisecond too little for short-trial.
function namedReplayClock(state, mode, fault) {
	const root = state.input.work;
	const clock = join(root, "clock.mjs");
	const reply = fault === "expired-read" ? 30_000 : 15_000;
	const intent = mode === "short-trial" ? 14_999 : 15_000;
	writeFileSync(
		clock,
		`import { existsSync, readFileSync } from "node:fs";
		import { join } from "node:path";
		if (process.argv[1]?.endsWith("/template-model-preflight-runner.mts")) {
			const { outputDirectory } = JSON.parse(readFileSync(process.argv[2]));
			const start = Date.now();
			Date.now = () => start + (
				existsSync(join(import.meta.dirname, "renewal-expired")) ? 30000 :
				existsSync(join(import.meta.dirname, "delayed-reply")) ? ${reply} :
				existsSync(join(outputDirectory, "submit-intent.json")) ? ${intent} : 0);
		}`,
		{ flag: "wx", mode: 0o600 },
	);
	state.input.env.NODE_OPTIONS += " --import=" + pathToFileURL(clock).href;
	state.onReturn = () => {
		state.now += fault === "renew-expired" ? 30_000 : reply;
	};
}

async function namedV4(t, id, selected, fault, watchExpiry, replay) {
	const state = await fixture(t, { namedV4: true, transports: { codex: sdk } });
	if (!state) return;
	const { work: root } = state.input;
	const original = state.prior();
	// All four originals predate this separate candidate deployment.
	state.now = start + 60000;
	state.named(id, original);
	const stage = join(root, "preview-template-preflight-p3");
	const archive = join(stage, "preflight-results");
	const trace = () =>
		read(join(root, "trace"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
	const hash = (value) => createHash("sha256").update(value).digest("hex");
	const readJob = (kind) =>
		JSON.parse(read(join(stage, kind, id + "-r1.json")));
	const proof = (kind) =>
		join(
			readJob(kind).outputDirectory,
			"template-model-preflight.receipt.json",
		);
	const companion = "claude-paseo";
	const stdio = "paseo-stdio";
	const kinds = id === "claude" ? [companion, stdio] : [stdio];
	const launches = fault && selected === companion ? [companion] : kinds;
	const scene = {
		ordinary: { sdk: true },
		id: selected,
		fault,
		now: state.now,
	};
	const sceneFile = join(root, "scene");
	const originalOptions = state.input.env.NODE_OPTIONS;
	let activated = 0;
	state.onMaterials = (file) => {
		assert.equal(file, join(root, ".secrets/p3/material/relay-key"));
		if (replay) {
			// Both Claude roles use the same template. Delay only this Turn.
			const ordinary = { sdk: true };
			if (launches[activated] === selected) {
				namedReplayClock(state, replay, fault);
				if (replay === "completed") ordinary.completedReply = id;
				else ordinary.poll = { id, mode: replay };
			} else {
				state.input.env.NODE_OPTIONS = originalOptions;
				state.onReturn = undefined;
			}
			writeFileSync(
				sceneFile,
				JSON.stringify({ ...scene, ordinary, now: state.now }),
			);
		}
		activated++;
	};
	const verifyExpiry = watchExpiry?.(state);
	if (fault === "expired-after" && !watchExpiry)
		state.onReturn = () => {
			state.now = cutoff;
		};
	if (fault === "changed-companion") {
		state.onCheck = () => {
			if (
				readdirSync(stage).includes(companion) &&
				readdirSync(join(stage, companion)).includes("claude-r1.json")
			) {
				const file = proof(companion);
				writeFileSync(file, read(file) + "\n");
			}
		};
	}
	writeFileSync(sceneFile, JSON.stringify(scene), { mode: 0o600, flag: "wx" });
	const result = await state.run().then(
		(value) => ({ value }),
		(error) => ({ error }),
	);
	const log = state.log();
	verifyExpiry?.();
	if (!fault) assert.equal(result.error, undefined, log);
	else
		assert.equal(
			result.error?.message,
			fault === "expired-after"
				? "VALIDATION_EXPIRED_OR_CLOCK_INVALID"
				: "PREVIEW_PREFLIGHT_MEASUREMENT_FAILED",
			log,
		);
	assert.equal(activated, launches.length);
	assert.equal(readdirSync(stage).includes("preflight-results"), !fault);
	assert.doesNotMatch(
		log,
		/privateKeyField|model-credential|synthetic-relay|hostSessionRef"|operationRef"|attemptRef"/,
	);
	const rows = trace();
	const phases = rows.filter((row) => row.step === "outer");
	assert.equal(phases.length, launches.length);
	const stored = !fault && unpack(read(archive))[0];
	if (stored) {
		for (const [key, value] of Object.entries(unpack(original)[0].files))
			assert.equal(stored.files[key], value, key);
	}
	const executions = new Set();
	for (const [index, kind] of launches.entries()) {
		const problem = selected === kind && fault;
		const job = readJob(kind);
		assert.equal(job.templateId, id);
		assert.equal(job.initialRelay.deadline, cutoff);
		assert.equal(job.transport, sdk);
		assert.equal(Boolean(job.paseoStdioCandidate), kind === stdio);
		const events = rows.slice(
			rows.indexOf(phases[index]),
			index + 1 < phases.length ? rows.indexOf(phases[index + 1]) : undefined,
		);
		const on = (step) => events.filter((row) => row.step === step);
		t.diagnostic(
			[
				id,
				kind,
				problem || "confirmed",
				...[
					"intent",
					"host",
					"upstream",
					"read",
					"model",
					"inner-result",
					"outer-result",
					"retired",
				].map((step) => step + "=" + on(step).length),
			].join(" "),
		);
		assert.equal(on("inner").length, 1);
		assert.notEqual(on("inner")[0].pid, phases[index].pid);
		assert.notEqual(phases[index].pid, process.pid);
		assert.equal(
			on("stdio-proof").length,
			Number(kind === stdio && problem !== "order"),
		);
		const resources = [
			"Pod",
			"Secret",
			"PersistentVolumeClaim",
			"NetworkPolicy",
			"ServiceAccount",
		];
		assert.deepEqual(
			on("delete").map((row) => row.kind),
			problem === "cleanup" ? ["Pod"] : resources,
		);
		assert.deepEqual(
			on("retired").map((row) => row.kind),
			problem === "cleanup" ? [] : resources,
		);
		if (problem === "relay-version" || problem === "order") {
			for (const step of ["intent", "material", "host", "upstream"])
				assert.equal(on(step).length, 0);
			continue;
		}
		const output = (name) => readFileSync(join(job.outputDirectory, name));
		assert.equal(on("intent").length, 1);
		const { executionId, intentSha256 } = on("intent")[0];
		const intent = JSON.parse(output("submit-intent.json"));
		assert.equal(hash(output("submit-intent.json")), intentSha256);
		assert.equal(intent.frozen.executionId, executionId);
		assert.equal(
			executionId,
			"template-validation-" + intent.initialMeasurement.measureId,
		);
		assert(!executions.has(executionId));
		executions.add(executionId);
		assert.deepEqual(intent.initialRelay, job.initialRelay);
		assert.equal(intent.frozen.executionSource, "eval");
		assert.equal(intent.frozen.channelId, "isolated-template-validation");
		assert.equal(
			intent.frozen.conversationId,
			"ack-preflight-" +
				intent.frozen.agentId.slice("template-validation-agent-".length),
		);
		for (const row of events)
			if (row.executionId) assert.equal(row.executionId, executionId);
		const records = (label) =>
			log
				.split("\n")
				.filter((line) => line.startsWith(label + " "))
				.map((line) => JSON.parse(line.slice(label.length + 1)));
		const [submission] = records(kind);
		assert.equal(submission.scope.intentSha256, intentSha256);
		const denied = [
			"unavailable",
			"revoked",
			"expired",
			"no-receiver",
		].includes(problem);
		assert.equal(on("key").length, Number(!denied));
		assert.equal(on("host").length, Number(!denied));
		assert.deepEqual(
			on("host-error").map((event) => event.status),
			["expired-read", "renew-denied"].includes(problem) ? [403] : [],
		);
		const reports = records(kind + "-account");
		if (denied) {
			assert.match(log, /PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE/);
			for (const step of ["upstream", "read", "inner-result", "outer-result"])
				assert.equal(on(step).length, 0);
		}
		const reads = on("read");
		for (const [i, page] of reads.entries())
			assert.equal(page.afterCursor, i ? reads[i - 1].cursor : null);
		if (replay && selected === kind) {
			const renewals = on("renew").map((row) => row.reads);
			const pages = reads.map((row) => row.count);
			t.diagnostic(
				`${kind} ${replay} pages=[${pages}] renewAfter=[${renewals}]`,
			);
			assert.equal(on("current").length, 1);
			assert.equal(
				on("completed-answer").length,
				Number(replay === "completed"),
			);
			assert.equal(on("running-answer").length, Number(replay !== "completed"));
			if (replay === "completed") {
				assert.deepEqual(renewals, []);
				assert.equal(reads.length, Number(problem !== "expired-read"));
			} else if (replay === "short-page" || replay === "empty-snapshot") {
				assert.deepEqual(renewals, []);
				assert.equal(reads.length, 2);
				assert.equal(pages[0], replay === "short-page" ? 8 : 0);
				assert(pages[1] > 0);
			} else {
				assert.deepEqual(
					pages.slice(0, 2),
					replay === "progress"
						? [1, 1]
						: replay === "alternating"
							? [0, 1]
							: [0, 0],
				);
				assert.equal(
					on("renew-boundary").length,
					Number(problem === "renew-expired"),
				);
				assert.deepEqual(
					renewals,
					replay === "short-trial" || problem === "renew-expired" ? [] : [2],
				);
				if (problem) assert.equal(reads.length, 2);
				else assert(reads.length >= 3);
			}
			if (problem) {
				assert.equal(on("inner-result").length, 0);
				assert.equal(on("outer-result").length, 0);
			}
		}
		const known = !denied && problem !== "missing-acceptance";
		const observed = log
			.split("\n")
			.filter((line) =>
				line.startsWith(
					"initial-preflight executionSha256=" +
						hash(executionId) +
						" runtime ",
				),
			)
			.map((line) => JSON.parse(line.split(" runtime ")[1]));
		assert.equal(observed.filter((row) => row.accepted).length, Number(known));
		if (known) {
			assert.equal(observed[0].hostSessionRefSha256, on("host")[0].session);
			assert.equal(observed[0].responseSha256, hash(output("in-flight.json")));
			if (problem === "expired-read")
				assert.match(log, /TEMPLATE_PREFLIGHT_EVENTS_READ_FAILED/);
			else assert(reads.length > 0);
		}
		const accepted =
			!problem ||
			["expired-after", "changed-companion", "no-account", "attempt"].includes(
				problem,
			);
		assert.equal(submission.submitted, accepted ? "accepted" : "unknown");
		if (!accepted) {
			assert.equal(reports.length, 0);
			if (problem === "missing-acceptance") assert.equal(reads.length, 0);
			if (problem === "lost-terminal") {
				assert.equal(on("terminal").length, 1);
				assert.equal(on("inner-result").length, 0);
			}
			if (problem === "wrong-model")
				assert.match(log, /TEMPLATE_PREFLIGHT_BINDING_INVALID/);
			if (problem === "cleanup") {
				assert.deepEqual(submission.cleanup.states, {
					Pod: "cleanup-unverified",
					Secret: "created",
					PersistentVolumeClaim: "created",
					NetworkPolicy: "created",
					ServiceAccount: "created",
				});
				assert.equal(on("inner-result").length, 1);
				assert.equal(on("outer-result").length, 0);
			}
			if (problem === "missing") {
				assert.equal(on("inner-result").length, 1);
				assert.equal(on("outer-result").length, 0);
			}
			if (problem === "wrong-id") {
				assert.equal(on("inner-result")[0].value.executionId, executionId);
				assert.equal(on("outer-result")[0].value.turn.executionId, "other");
			}
			continue;
		}
		const count = id === "codex" ? 2 : 1;
		for (const step of [
			"current",
			"inner-result",
			"outer-result",
			"terminal",
			"proof",
		])
			assert.equal(on(step).length, 1, step);
		for (const step of ["upstream", "authorize", "model"])
			assert.equal(on(step).length, count, step);
		assert.equal(on("terminal")[0].status, "completed");
		assert.deepEqual(
			on("journal").map((row) => row.count),
			[3 * count],
		);
		const turn = on("inner-result")[0].value;
		const returned = on("outer-result")[0].value;
		assert.deepEqual(returned.turn, turn);
		assert.equal(turn.hostSessionRefSha256, on("host")[0].session);
		assert.equal(turn.executionId, executionId);
		assert.equal(turn.intentSha256, intentSha256);
		assert.equal(turn.checkpointSha256, hash(output("in-flight.json")));
		assert.equal(
			returned.cleanup.sha256,
			hash(output("owned-resource-identities.json")),
		);
		assert.deepEqual(
			returned.cleanup.states,
			Object.fromEntries(resources.map((k) => [k, "deleted"])),
		);
		if (problem === "changed-companion") {
			assert.notEqual(hash(read(proof(kind))), turn.rawSha256);
			continue;
		}
		assert.equal(hash(read(proof(kind))), turn.rawSha256);
		const raw = JSON.parse(read(proof(kind)));
		const name =
			{ opencode: "anthropic_test-model", pi: "configured_test-model" }[id] ??
			"test-model";
		assert.equal(raw.modelId, "test-model");
		assert.equal(raw.modelFactSource, "protected-driver-journal");
		assert.equal(raw.modelFactsInV4EventStream, true);
		assert.deepEqual(raw.nativeTelemetryModelIds, [name]);
		assert.equal(raw.provider, kind === stdio ? id : undefined);
		assert.equal(
			raw.stdioRelaySha256,
			kind === stdio ? hash(p3Application) : undefined,
		);
		const expected = on("model").map(({ operationSha256, attemptSha256 }) => ({
			operationSha256,
			attemptSha256,
			usage: { inputTokens: 10, outputTokens: 2 },
		}));
		const reported =
			problem === "attempt"
				? expected.map((op) => ({ ...op, attemptSha256: hash("different") }))
				: expected;
		if (problem === "attempt") {
			assert.notEqual(reported[0].attemptSha256, expected[0].attemptSha256);
			assert.equal(
				observed.find((row) => row.phase === "completed").attemptSha256,
				expected[0].attemptSha256,
			);
		}
		assert.deepEqual(turn.operations, reported);
		assert.deepEqual(
			on("phase").map((row) => [
				row.operation,
				row.attempt,
				row.phase,
				row.model.modelId,
			]),
			expected.flatMap((op) =>
				["intent", "started", "completed"].map((phase) => [
					op.operationSha256,
					op.attemptSha256,
					phase,
					name,
				]),
			),
		);
		assert.deepEqual(
			reports,
			reported.map((op) => ({
				intentSha256,
				...op,
				...(problem === "no-account" || problem === "attempt"
					? { account: "unknown" }
					: { result: "completed", fee: "pending" }),
			})),
		);
		if (stored) {
			for (const [key, value] of [
				["candidate", turn.candidateSha256],
				["preflight", returned.preflightSha256],
			]) {
				const bytes = Buffer.from(
					stored.files["evidence/" + kind + "/" + key + ".json"],
					"base64",
				);
				assert.equal(hash(bytes), value);
				assert.equal(JSON.parse(bytes).executionId, executionId);
			}
			const binding = decode(
				stored.files["api/" + kind + "-candidate-binding.json"],
			);
			assert.equal(
				binding.capacity.conformanceEvidenceHash,
				returned.capacitySha256,
			);
			assert.equal(binding.target.templateId, id);
			if (kind === stdio) assert.equal(binding.target.provider, id);
		}
	}
	const before = state.log();
	await assert.rejects(state.run, { code: "EEXIST" });
	assert.deepEqual(trace(), rows);
	assert.equal(state.log(), before);
	assert.equal(activated, launches.length);
}

test("p3 reuse clock preserves the first account but stops between confirmed originals", (t) =>
	namedV4(t, "claude", "claude-paseo", "expired-after", (state) => {
		const files = [
			"submit-intent.json",
			"owned-resource-identities.json",
			"in-flight.json",
			"template-model-preflight.receipt.json",
			"template-validation-claude.candidate.json",
			"template-model-validation.receipt.json",
			"runtime-capacity.receipt.json",
		];
		const opened = [];
		const clocks = [];
		// The first pass checks the returned originals. On the next pass,
		// the sixth open reaches equality before the capacity receipt.
		watchReuseOpens(t, (file) => {
			if (
				!files.includes(basename(file)) ||
				!state.log().includes("claude-paseo-account ")
			)
				return;
			opened.push(basename(file));
			clocks.push(Date.now.mock.callCount());
			if (opened.length === files.length * 2 - 1) state.now = cutoff;
		});
		return () => {
			assert.deepEqual(opened, [...files, ...files.slice(0, -1)]);
			assert(clocks.every((n, i) => i === 0 || n > clocks[i - 1]));
			assert.equal(state.reads, 3);
		};
	}));

test("p3 reuse clock rejects a finished pack before restoring any release files", (t) =>
	namedV4(t, "codex", "paseo-stdio", "expired-after", (state) => {
		const root = join(state.input.slot.laneRoot, ".secrets/p3");
		const before = readdirSync(root, { recursive: true }).sort();
		const gzip = zlib.gzipSync;
		let packed = 0;
		t.mock.method(zlib, "gzipSync", (body, ...args) => {
			const bytes = gzip(body, ...args);
			if (body.includes("api/paseo-stdio-candidate-binding.json")) {
				packed++;
				state.now = cutoff;
			}
			return bytes;
		});
		syncBuiltinESMExports();
		return () => {
			assert.equal(packed, 1);
			assert.deepEqual(readdirSync(root, { recursive: true }).sort(), before);
		};
	}));

test("p3 reuse clock leaves the withdrawal projection intact if compression fails", async (t) => {
	const state = await fixture(t);
	state.named("pi", state.prior());
	state.archive = state.prior("pi");
	state.withdraw(state.archive);
	// This withdrawal is independent of the expired adoption.
	state.now = cutoff + 1;
	const root = join(state.input.slot.laneRoot, ".secrets/p3");
	const before = readdirSync(root, { recursive: true }).sort();
	const failure = new Error("synthetic archive compression failed");
	t.mock.method(zlib, "gzipSync", () => {
		throw failure;
	});
	syncBuiltinESMExports();
	await assert.rejects(state.run, (error) => error === failure);
	assert.equal(zlib.gzipSync.mock.callCount(), 1);
	assert.deepEqual(readdirSync(root, { recursive: true }).sort(), before);
	assert(
		!readdirSync(state.input.work, { recursive: true }).some(
			(file) => basename(file) === "preflight-results",
		),
	);
	state.check([]);
});

for (const id of ids)
	test("p3 named V4 confirms original results before archiving " + id, (t) =>
		namedV4(t, id),
	);

for (const [id, kind, replay, fault] of [
	["codex", "paseo-stdio", "completed"],
	["claude", "claude-paseo", "short-page"],
	["claude", "paseo-stdio", "empty-snapshot"],
	["pi", "paseo-stdio", "progress"],
	["opencode", "paseo-stdio", "alternating"],
	["pi", "paseo-stdio", "short-trial"],
	["claude", "claude-paseo", "completed", "expired-read"],
	["codex", "paseo-stdio", "completed", "lost-terminal"],
	["pi", "paseo-stdio", "empty", "renew-expired"],
	["opencode", "paseo-stdio", "empty", "renew-denied"],
	["claude", "paseo-stdio", "empty", "lost-renewal"],
])
	test(`p3 named replay ${id} ${kind} ${replay} ${fault ?? "confirmed"}`, (t) =>
		namedV4(t, id, kind, fault, undefined, replay));

for (const [id, selected, faults] of [
	[
		"claude",
		"claude-paseo",
		[
			"unavailable",
			"missing-acceptance",
			"lost-terminal",
			"attempt",
			"no-account",
			"cleanup",
			"expired-after",
			"changed-companion",
		],
	],
	["claude", "paseo-stdio", ["revoked", "no-receiver", "missing", "wrong-id"]],
	["pi", "paseo-stdio", ["expired", "relay-version"]],
	["opencode", "paseo-stdio", ["wrong-model"]],
	["codex", "paseo-stdio", ["order"]],
])
	for (const fault of faults)
		test("p3 named V4 stops on " + selected + " " + fault, (t) =>
			namedV4(t, id, selected, fault),
		);
