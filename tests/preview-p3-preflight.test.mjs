import assert from "node:assert/strict";
import child from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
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
import { measurePreviewTemplatePreflight } from "../deploy/ack/preview-template-preflight.ts";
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
const batch = ids.flatMap((id) => row(id));

// Only replace the selected child program and the Helm reader. Use the real
// writer, preparer, App renderer, adoption, capacity gate and archive codec.
// The IPC peer counts each synthetic acceptance, independently of file reads.
async function fixture(t, { transports = {}, executor, fault, ordinary } = {}) {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "p3-batch-"));
	const log = openSync(join(root, "private.log"), "wx", 0o600);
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
		log: () => read(join(root, "private.log")),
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
			if (result.status && !state.fault) assert.fail(result.stderr.toString());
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
		},
		assertMaterialsCurrent() {
			if (input.initialRelay)
				state.now =
					start + events().filter((e) => e.phase === "cleanup").length * 10000;
			state.onMaterials?.();
			clock();
		},
	});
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
			const archive = await state.run();
			state.check(batch);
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
				previous.filter((e) => e.phase === "intent").map((e) => e.id),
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
				state.check(batch);
				assert.deepEqual(state.events(), previous);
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
				const fault = { template: "codex", stage: "sdk", kind: "lost" };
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

test("p3 first install rejects Claude SDK at the four-template rule before either process or any receiver", async (t) => {
	const state = await fixture(t, { transports: { codex: sdk, claude: sdk } });
	await assert.rejects(state.run, /CLAUDE_SDK_SINGLE_AGENT_ONLY/);
	assert.equal(state.input.initialRelay.runId, "421");
	assert.equal(state.input.initialRelay.attempt, "1");
	assert.equal(state.log(), "");
	state.check([]);
});

test("p3 initial batch binds ECI Codex SDK capacity to the same deployment and adopts all four originals", async (t) => {
	const state = await fixture(t, { transports: { codex: sdk, opencode: sdk } });
	const [snapshot] = unpack(await state.run());
	state.check(batch);
	assert.equal(state.reads, 0);
	const idsOnDisk = ids.map(
		(id) =>
			decode(snapshot.files["api/template-validation-" + id + ".json"])
				.candidate.executionId,
	);
	assert.deepEqual(
		idsOnDisk,
		state
			.events()
			.filter((e) => e.phase === "model")
			.map((e) => e.id),
	);
	const profiles = decode(
		snapshot.files["worker/execution-capacity-profiles.json"],
	).profiles;
	const receipt = decode(
		snapshot.files[
			"evidence/capacity/" +
				profiles.find((p) => p.imageDigest === digest("codex"))
					.conformanceEvidenceHash +
				".json"
		],
	);
	const actual = decode(
		snapshot.files["evidence/template-validation/codex/preflight.json"],
	);
	assert.throws(
		() =>
			assertTemplateCapacityReceipt(
				receipt,
				actual,
				actual,
				p3Application,
				undefined,
			),
		/RUNTIME_INPUT_CAPACITY_TUPLE_INVALID/,
	);
	assert.equal(state.log().match(/run=421\/1 measure=/g).length, 4);
	await assert.rejects(state.run, { code: "EEXIST" });
	state.check(batch);
});

test("p3 adoption reuses the original four, enforces each clock, and never refreshes on withdrawal", async (t) => {
	const state = await fixture(t);
	const original = await state.run();
	const [snapshot] = unpack(original);
	assert.deepEqual(
		ids.map(
			(id) =>
				decode(
					snapshot.files[
						"evidence/template-validation/" + id + "/candidate.json"
					],
				).validatedAt,
		),
		ids.map((_, i) => start + i * 10000),
	);
	const expected = [...batch];
	for (const id of ids) {
		state.now = cutoff - 1;
		state.named(id, original);
		const selected = await state.run();
		if (id === "claude") expected.push(...row(id, "sdk"));
		expected.push(...row(id, "stdio"));
		state.check(expected);
		const file = decode(previewPaseoStdioBindingFromArchive(selected));
		assert.equal(file.target.templateId, id);
		assert.equal(
			String(file.target.installedRun),
			state.input.env.GITHUB_RUN_ID,
		);
		assert.equal(file.target.installedAttempt, 1);
		assert.equal(
			Boolean(previewClaudePaseoBindingFromArchive(selected)),
			id === "claude",
		);
		const [installed] = unpack(selected);
		for (const [key, value] of Object.entries(snapshot.files))
			assert.equal(installed.files[key], value);
		state.now = cutoff;
		state.named(id, original);
		await assert.rejects(
			state.run,
			/PREVIEW_PREFLIGHT_MEASUREMENT_FAILED|VALIDATION_EXPIRED_OR_CLOCK_INVALID/,
		);
		state.check(expected);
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
		state.check(expected);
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
		"p3 rejects Codex SDK " +
			kind +
			" drift in the final four-template validation without a retry",
		async (t) => {
			const state = await fixture(t, {
				transports: { codex: sdk },
				fault: { stage: "install", template: "codex", kind },
			});
			await assert.rejects(state.run, expected);
			assert.equal(state.log().match(/"cleanup":"verified"/g).length, 4);
			await assert.rejects(state.run, { code: "EEXIST" });
			state.check(batch);
		},
	);
}
for (const kind of ["lost", "wrong-operation", "cleanup"]) {
	test(
		"p3 retains only proven facts and cannot restart the current or next job on " +
			kind,
		async (t) => {
			const state = await fixture(t, {
				fault: { stage: "install", template: "claude", kind },
			});
			await assert.rejects(state.run, /PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/);
			await assert.rejects(state.run, { code: "EEXIST" });
			state.check([
				...row("codex"),
				...row("claude").slice(
					0,
					kind === "lost" ? 5 : kind === "cleanup" ? 6 : 7,
				),
			]);
			assert.equal(state.log().match(/"cleanup":"verified"/g).length, 1);
			assert.match(
				state.log(),
				kind === "cleanup"
					? /"modelOperationCount":1,"cleanup":"unknown"/
					: /"submitted":"unknown"/,
			);
			assert.equal(state.log().match(/run=421\/1 measure=/g).length, 2);
		},
	);
}

test("p3 rechecks scope, original archive and time before every named start, including the Claude pair", async (t) => {
	const state = await fixture(t);
	const original = await state.run();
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
	state.check(batch);
	state.named("claude", original);
	state.now = cutoff - 1;
	state.onReturn = () => {
		state.now = cutoff;
	};
	await assert.rejects(state.run, /VALIDATION_EXPIRED_OR_CLOCK_INVALID/);
	assert.match(state.log(), /claude-paseo .*"cleanup":"verified"/);
	await assert.rejects(state.run, { code: "EEXIST" });
	state.check([...batch, ...row("claude", "sdk")]);
});

test("p3 never dispatches stdio after an unretired Claude SDK or falls back to ordinary measurement", async (t) => {
	const state = await fixture(t, {
		fault: { stage: "sdk", template: "claude", kind: "cleanup" },
	});
	const archive = await state.run();
	state.named("claude", archive);
	await assert.rejects(state.run, /PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/);
	assert.match(state.log(), /claude-paseo .*"cleanup":"unknown"/);
	await assert.rejects(state.run, { code: "EEXIST" });
	state.check([...batch, ...row("claude", "sdk").slice(0, 6)]);
});

for (const stop of ["expired", "withdrawn"]) {
	test(
		"p3 does not launch the second template after the first cleanup when " +
			stop,
		async (t) => {
			const state = await fixture(t);
			state.onMaterials = () => {
				if (!state.events().some((event) => event.phase === "cleanup")) return;
				if (stop === "expired") state.now = p3Deadline;
				else throw Error("synthetic authorization withdrawn");
			};
			await assert.rejects(
				state.run,
				stop === "expired"
					? /PREVIEW_INITIAL_NETWORK_INVALID/
					: /synthetic authorization withdrawn/,
			);
			assert.match(state.log(), /initial-model-egress .*"cleanup":"verified"/);
			state.check(row("codex"));
		},
	);
}
