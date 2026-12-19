import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash, createPublicKey, randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import {
	createPreflightAttemptStore,
	measurementAttemptLimit,
	measurementAttemptWindowMs,
	measurementTupleKey,
	preflightResultByteLimit,
	preflightResultSecret,
	productionPreflightCutoverBoundary,
} from "../deploy/ack/preflight-attempts.ts";
import { unpack } from "../deploy/ack/preflight-results.ts";
import {
	projectProductionMeasurement,
	reclaimStalePreflightPods,
} from "../deploy/ack/production-template-measurement.ts";
import {
	measurementTupleForPreflightJob,
	prepareDeployedTemplatePreflightJob,
	renderTemplatePreflightPod,
	validateTemplatePreflightJob,
} from "../deploy/ack/template-model-preflight.mjs";
import {
	persistProtectedTemplateFailure,
	persistProtectedTemplateSuccess,
	requireProtectedRuntimeV4,
	runProtectedDeployedTemplate,
} from "../deploy/ack/template-preflight-production.ts";
import {
	measurementAppSource,
	measurementBatch,
} from "./support/preflight-measurement-batch.mjs";
import { createProtectedPreflightApp } from "./support/protected-preflight-app.mjs";

const tuple = {
	schemaVersion: 1,
	clusterUid: "cluster-1",
	namespaceUid: "namespace-1",
	installationId: "installation-1",
	templateId: "codex",
	purpose: "capacity-and-model",
	appSource: "a".repeat(40),
	imageDigest: `sha256:${"b".repeat(64)}`,
	driver: "codex",
	protocol: "openai-responses-v1",
	transport: "paseo-sdk-pod",
	agentCompute: "eci",
	sessionCompute: "acs",
	resourceHash: "c".repeat(64),
	budgetHash: "d".repeat(64),
	configurationHash: "e".repeat(64),
};

test("measurement eligibility follows effective Relay, placement and PVC settings", () => {
	const job = {
		namespace: "agent-infra",
		sourceCommit: tuple.appSource,
		imageDigest: tuple.imageDigest,
		templateId: tuple.templateId,
		driver: tuple.driver,
		protocol: tuple.protocol,
		transport: tuple.transport,
		configurationRevision: "test-revision",
		runtimeConfigVersion: "test-runtime",
		modelId: "test-model",
		modelOptionId: "test:model",
		reasoningLevel: "high",
		approvedRelayOrigin: "https://relay.example.test",
	};
	const policy = {
		resourceProfileRef: "tiny",
		resources: {
			requests: { cpu: "1", memory: "1Gi" },
			limits: { cpu: "1", memory: "1Gi" },
		},
		storageSize: "20Gi",
		storageClassName: "approved-class-a",
	};
	const key = (input, resourcePolicy = policy) =>
		measurementTupleKey(
			projectProductionMeasurement(input, tuple, resourcePolicy),
		);
	assert.equal(
		key(job),
		key({ ...job, approvedRelayOrigin: "https://relay.example.test/" }),
	);
	assert.equal(
		key(job),
		key({
			...job,
			expectedNodePrefix: "virtual-kubelet-",
			expectedReply: "READY",
		}),
	);
	assert.notEqual(
		key(job),
		key(job, { ...policy, storageClassName: "approved-class-b" }),
	);
	assert.equal(
		key({ ...job, expectedReply: "READY" }),
		key({ ...job, expectedReply: "OK" }),
	);
});

const origin = {
	run: "123",
	attempt: "1",
	planSha256: "1".repeat(64),
	approvalRef: "application-approval-1",
	principalRef: "production-deployer",
	authorizationRevision: "production-auth-1",
	validationId: "validation-1",
	evidenceRef: "run-123-attempt-1",
};
const measuringRun = { run: origin.run, attempt: origin.attempt };
const attemptsField = "measurement-attempts.v1.gz";
const encodeLedger = (records, schemaVersion = 1) =>
	gzipSync(Buffer.from(JSON.stringify({ schemaVersion, records }))).toString(
		"base64",
	);
const decodeLedger = (value) =>
	JSON.parse(gunzipSync(Buffer.from(value, "base64")));
const sha = (value) => createHash("sha256").update(value).digest("hex");
// The production ledger holds this cutover boundary record since 47792421334/1 (ADR-0067).
const boundaryTuple = { ...tuple, templateId: "claude", driver: "claude" };
const boundaryRecords = () => ({
	[measurementTupleKey(boundaryTuple)]: {
		legacy: {
			boundaryRef: productionPreflightCutoverBoundary,
			evidenceSha256: "f".repeat(64),
			outcome: "no-prior-attempt",
		},
	},
});
const clock = (start = Date.UTC(2026, 11, 11)) => {
	let current = start;
	return {
		now: () => current,
		advance(ms) {
			current += ms;
		},
	};
};

// This adapter simulates a single Secret and Kubernetes optimistic concurrency.
// The command is run independently for both executor instances in each case.
function secret(records = boundaryRecords()) {
	const name = preflightResultSecret;
	const object = {
		metadata: { name, uid: "secret-1", resourceVersion: "13" },
		data: records ? { [attemptsField]: encodeLedger(records) } : {},
	};
	let conflictNextPatch = false;
	let patchCount = 0;
	let dropNextPatchResponse = false;
	const request = async (args) => {
		assert.equal(args[2], name);
		if (args[0] === "get") return JSON.stringify(object);
		assert.equal(args[0], "patch");
		patchCount++;
		await new Promise((resolve) => setImmediate(resolve));
		const patch = JSON.parse(
			readFileSync(args[args.indexOf("--patch-file") + 1], "utf8"),
		);
		if (conflictNextPatch) {
			conflictNextPatch = false;
			object.metadata.resourceVersion = String(
				Number(object.metadata.resourceVersion) + 1,
			);
		}
		for (const part of patch) {
			if (part.op === "test") {
				const key = part.path.split("/").at(-1);
				if (object.metadata[key] !== part.value) throw new Error("409");
			} else {
				assert.equal(part.path, "/data");
				object.data = part.value;
			}
		}
		object.metadata.resourceVersion = String(
			Number(object.metadata.resourceVersion) + 1,
		);
		if (dropNextPatchResponse) {
			dropNextPatchResponse = false;
			throw new Error("response dropped after commit");
		}
		return JSON.stringify(object);
	};
	return {
		request,
		patchCount: () => patchCount,
		archive() {
			return unpack(object.data["results.gz"]);
		},
		data: () => structuredClone(object.data),
		ledger: () => decodeLedger(object.data[attemptsField]),
		seed(records, schemaVersion = 1) {
			object.data[attemptsField] = encodeLedger(records, schemaVersion);
		},
		conflictOnNextPatch() {
			conflictNextPatch = true;
		},
		loseNextPatchResponse() {
			dropNextPatchResponse = true;
		},
	};
}

async function passedMeasurement(store, measured, run = origin) {
	const { attemptId } = await store.startAttempt(measured, {
		...run,
		validationId: `validation-${randomUUID()}`,
	});
	const capacity = Buffer.from(
		JSON.stringify({ measured: measurementTupleKey(measured) }),
	).toString("base64");
	const capacitySha256 = sha(Buffer.from(capacity, "base64"));
	await store.recordTerminal(measured, attemptId, {
		outcome: "passed",
		candidateSha256: "6".repeat(64),
		capacitySha256,
	});
	return { attemptId, capacity, capacitySha256 };
}

const codexFiles = [
	"api/template-validation-codex.json",
	"worker/execution-capacity-profiles.json",
	"evidence/template-validation/codex/preflight.json",
	"evidence/template-validation/codex/candidate.json",
];
const adoptionSnapshot = (measurements) => ({
	source: tuple.appSource,
	capacity: "2".repeat(64),
	codexOnly: true,
	files: {
		...Object.fromEntries(
			codexFiles.map((file) => [file, Buffer.from(file).toString("base64")]),
		),
		...Object.fromEntries(
			measurements.map(({ capacity, capacitySha256 }) => [
				`evidence/capacity/${capacitySha256}.json`,
				capacity,
			]),
		),
	},
});

test("Linux kubectl locally consumes the complete preflight CAS patch", {
	skip: process.platform !== "linux" && "requires Linux kubectl",
}, async (t) => {
	const kubectl = (args, input) =>
		spawnSync("kubectl", ["--kubeconfig=/dev/null", ...args], {
			encoding: "utf8",
			env: { PATH: process.env.PATH },
			input,
			stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
		});
	const client = kubectl(["version", "--client"]);
	if (client.error?.code === "ENOENT") {
		t.skip("kubectl client is unavailable");
		return;
	}
	assert.equal(client.status, 0, client.stderr);

	const directory = mkdtempSync(join(tmpdir(), "preflight-local-client-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const file = join(directory, "secret.json");
	const retained = Buffer.alloc(128 * 1024, 0x61).toString("base64");
	writeFileSync(
		file,
		JSON.stringify({
			apiVersion: "v1",
			kind: "Secret",
			metadata: {
				name: preflightResultSecret,
				uid: "synthetic",
				resourceVersion: "13",
			},
			data: { retained, [attemptsField]: encodeLedger(boundaryRecords()) },
		}),
	);

	let patchResult;
	const store = createPreflightAttemptStore((args, input) => {
		if (args[0] === "get") return readFileSync(file, "utf8");
		patchResult = kubectl(
			["patch", "--local", "-f", file, ...args.slice(3, -2), "-o", "json"],
			input,
		);
		if (patchResult.status !== 0) throw new Error("local kubectl patch failed");
		writeFileSync(file, patchResult.stdout);
		return patchResult.stdout;
	});
	const attempt = await store.startAttempt(tuple, origin).catch((error) => {
		assert.equal(patchResult?.status, 0, patchResult?.stderr);
		throw error;
	});
	assert.deepEqual(await store.read(tuple), [attempt]);
	const patched = JSON.parse(readFileSync(file, "utf8"));
	assert.equal(patched.metadata.uid, "synthetic");
	assert.equal(patched.metadata.resourceVersion, "13");
	assert.ok(patched.data.retained === retained);
});

test("the semantic key is canonical and distinguishes an ECI measurement from ACS", () => {
	const reordered = Object.fromEntries(Object.entries(tuple).reverse());
	assert.equal(measurementTupleKey(tuple), measurementTupleKey(reordered));
	assert.notEqual(
		measurementTupleKey(tuple),
		measurementTupleKey({ ...tuple, sessionCompute: "eci" }),
	);
	assert.throws(
		() => measurementTupleKey({ ...tuple, workflowAttempt: 2 }),
		/PREFLIGHT_MEASUREMENT_TUPLE_INVALID/u,
	);
});

test("without the cutover boundary no measurement attempt starts", async (t) => {
	for (const [name, records] of Object.entries({
		"an empty ledger": null,
		"a ledger with only other boundaries": {
			[measurementTupleKey(boundaryTuple)]: {
				legacy: {
					boundaryRef: "preflight-authority-1",
					evidenceSha256: "f".repeat(64),
					outcome: "no-prior-attempt",
				},
			},
		},
	}))
		await t.test(name, async () => {
			const fixture = secret(records);
			const store = createPreflightAttemptStore(fixture.request);
			await assert.rejects(
				store.admission([tuple]),
				/PREFLIGHT_CUTOVER_BOUNDARY_UNRECORDED/u,
			);
			await assert.rejects(
				store.startAttempt(tuple, origin),
				/PREFLIGHT_CUTOVER_BOUNDARY_UNRECORDED/u,
			);
			assert.equal(fixture.patchCount(), 0);
			assert.deepEqual(await store.read(tuple), []);
		});
});

test("an earlier failed, unknown or unadopted attempt never blocks a later run's new attempt", async () => {
	for (const previous of ["failed", "unknown", "passed"]) {
		const fixture = secret();
		const store = createPreflightAttemptStore(fixture.request);
		const first = await store.startAttempt(tuple, origin);
		if (previous === "failed")
			await store.recordTerminal(tuple, first.attemptId, {
				outcome: "failed",
				evidenceSha256: "3".repeat(64),
			});
		if (previous === "passed")
			await store.recordTerminal(tuple, first.attemptId, {
				outcome: "passed",
				candidateSha256: "4".repeat(64),
				capacitySha256: "5".repeat(64),
			});
		const recorded = await store.read(tuple);
		assert.deepEqual((await store.admission([tuple])).limited, [], previous);
		await assert.rejects(
			store.startAttempt(tuple, { ...origin, run: "124" }),
			/PREFLIGHT_ATTEMPT_ORIGIN_REUSED/u,
		);
		const next = await store.startAttempt(tuple, {
			...origin,
			run: "124",
			validationId: "validation-2",
		});
		assert.notEqual(next.attemptId, first.attemptId);
		assert.equal(next.terminal, undefined);
		assert.deepEqual(await store.read(tuple), [...recorded, next], previous);
	}
});

test("a tuple starts at most ten attempts in any 24 hours, whatever their outcome", async () => {
	assert.equal(measurementAttemptLimit, 10);
	assert.equal(measurementAttemptWindowMs, 24 * 60 * 60 * 1000);
	const fixture = secret();
	const time = clock();
	const store = createPreflightAttemptStore(fixture.request, {
		now: time.now,
	});
	const other = { ...tuple, sessionCompute: "eci" };
	const oldest = time.now();
	const outcomes = [
		{ outcome: "failed" },
		undefined,
		{
			outcome: "passed",
			candidateSha256: "4".repeat(64),
			capacitySha256: "5".repeat(64),
		},
	];
	for (const [index, terminal] of Array.from(
		{ length: measurementAttemptLimit },
		(_, index) => outcomes[index % outcomes.length],
	).entries()) {
		const { attemptId } = await store.startAttempt(tuple, {
			...origin,
			run: String(200 + index),
			validationId: `validation-${index}`,
		});
		if (terminal) await store.recordTerminal(tuple, attemptId, terminal);
		time.advance(60_000);
	}
	assert.deepEqual(await store.admission([tuple, other]), { limited: [tuple] });
	const before = fixture.data();
	const patches = fixture.patchCount();
	await assert.rejects(
		store.startAttempt(tuple, {
			...origin,
			run: "210",
			validationId: "validation-limit",
		}),
		/PREFLIGHT_ATTEMPT_LIMIT_REACHED/u,
	);
	assert.equal(fixture.patchCount(), patches);
	assert.deepEqual(fixture.data(), before);
	await store.startAttempt(other, {
		...origin,
		run: "211",
		validationId: "validation-other",
	});
	// The oldest attempt leaves the window 24 hours after it started.
	time.advance(oldest + measurementAttemptWindowMs - 1 - time.now());
	assert.deepEqual((await store.admission([tuple])).limited, [tuple]);
	time.advance(1);
	assert.deepEqual((await store.admission([tuple])).limited, []);
	await store.startAttempt(tuple, {
		...origin,
		run: "212",
		validationId: "validation-after-window",
	});
	assert.equal((await store.read(tuple)).length, measurementAttemptLimit + 1);
});

test("a lost or conflicting CAS response keeps exactly one new attempt", async () => {
	for (const fault of ["loseNextPatchResponse", "conflictOnNextPatch"]) {
		const fixture = secret();
		const store = createPreflightAttemptStore(fixture.request);
		fixture[fault]();
		const attempt = await store.startAttempt(tuple, origin);
		assert.deepEqual(
			await createPreflightAttemptStore(fixture.request).read(tuple),
			[attempt],
			fault,
		);
	}
});

test("an attempt keeps its first terminal and the ledger stores only digests", async (t) => {
	const directory = realpathSync(
		mkdtempSync(join(tmpdir(), "protected-attempt-terminal-")),
	);
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const fixture = secret();
	const store = createPreflightAttemptStore(fixture.request);
	const job = { sourceCommit: tuple.appSource, imageDigest: tuple.imageDigest };
	const privateDetail = "synthetic private Runtime detail";
	const measurement = async (index) => {
		const measured = { ...tuple, configurationHash: String(index).repeat(64) };
		const validationId = `template-validation-${index}`;
		const { attemptId } = await store.startAttempt(measured, {
			...origin,
			validationId,
		});
		const outputDirectory = join(directory, String(index));
		mkdirSync(outputDirectory, { mode: 0o700 });
		const write = (name, value) =>
			writeFileSync(join(outputDirectory, name), value, { mode: 0o600 });
		return {
			measurement: { store, tuple: measured, attemptId, validationId },
			outputDirectory,
			write,
		};
	};
	const failed = await measurement(1);
	const failure = Buffer.from(
		JSON.stringify({
			...job,
			executionId: failed.measurement.validationId,
			submitStatus: "unknown",
			detail: privateDetail,
		}),
	);
	failed.write("terminal-failure.json", failure);
	const foreign = await measurement(2);
	foreign.write(
		"terminal-failure.json",
		JSON.stringify({ ...job, executionId: "another-execution" }),
	);
	const missing = await measurement(3);
	for (const { measurement: current, outputDirectory } of [
		failed,
		foreign,
		missing,
	])
		await persistProtectedTemplateFailure(current, { outputDirectory, ...job });

	const passed = await measurement(4);
	const candidate = Buffer.from(
		JSON.stringify({
			executionId: passed.measurement.validationId,
			detail: privateDetail,
		}),
	);
	const capacity = Buffer.from(
		JSON.stringify({ terminalStatus: "completed", detail: privateDetail }),
	);
	passed.write("template-validation-codex.candidate.json", candidate);
	passed.write("runtime-capacity.receipt.json", capacity);
	await persistProtectedTemplateSuccess(passed.measurement, {
		templateId: "codex",
		outputDirectory: passed.outputDirectory,
	});
	const drifted = await measurement(5);
	drifted.write(
		"template-validation-codex.candidate.json",
		JSON.stringify({ executionId: "another-execution" }),
	);
	drifted.write("runtime-capacity.receipt.json", capacity);
	await assert.rejects(
		persistProtectedTemplateSuccess(drifted.measurement, {
			templateId: "codex",
			outputDirectory: drifted.outputDirectory,
		}),
		/PREFLIGHT_ATTEMPT_ORIGIN_MOVED/u,
	);

	const terminals = [];
	for (const { measurement: current } of [
		failed,
		foreign,
		missing,
		passed,
		drifted,
	])
		terminals.push((await store.read(current.tuple))[0].terminal);
	assert.deepEqual(terminals, [
		{ outcome: "failed", evidenceSha256: sha(failure) },
		{ outcome: "failed" },
		{ outcome: "failed" },
		{
			outcome: "passed",
			candidateSha256: sha(candidate),
			capacitySha256: sha(capacity),
		},
		undefined,
	]);
	const attempts = await store.readForTuples([
		passed.measurement.tuple,
		drifted.measurement.tuple,
	]);
	assert.deepEqual(
		attempts.get(measurementTupleKey(passed.measurement.tuple))[0].terminal,
		terminals[3],
	);
	assert.equal(
		attempts.get(measurementTupleKey(drifted.measurement.tuple))[0].terminal,
		undefined,
	);
	assert.doesNotMatch(JSON.stringify(fixture.ledger()), /synthetic private/u);

	const { tuple: measured, attemptId } = passed.measurement;
	const patches = fixture.patchCount();
	await store.recordTerminal(measured, attemptId, terminals[3]);
	assert.equal(fixture.patchCount(), patches);
	await assert.rejects(
		store.recordTerminal(measured, attemptId, { outcome: "failed" }),
		/PREFLIGHT_ATTEMPT_EVIDENCE_MOVED/u,
	);
	await assert.rejects(
		store.recordTerminal(measured, "another-attempt", { outcome: "failed" }),
		/PREFLIGHT_ATTEMPT_ORIGIN_MOVED/u,
	);
	await assert.rejects(
		store.recordTerminal(measured, attemptId, {
			outcome: "failed",
			evidence: "inline",
		}),
		/PREFLIGHT_ATTEMPT_TERMINAL_INVALID/u,
	);
});

test("only the measuring run adopts its passed attempt", async () => {
	const fixture = secret();
	const store = createPreflightAttemptStore(fixture.request);
	const measured = await passedMeasurement(store, tuple);
	const snapshot = adoptionSnapshot([measured]);
	const bindings = [{ tuple, attemptId: measured.attemptId }];
	const unchanged = fixture.data();
	for (const run of [
		{ run: "124", attempt: "1" },
		{ run: origin.run, attempt: "2" },
	]) {
		await assert.rejects(
			store.completeMeasurements(bindings, snapshot, run),
			/PREFLIGHT_ATTEMPT_ADOPTION_RUN_MISMATCH/u,
		);
		assert.deepEqual(fixture.data(), unchanged);
	}
	fixture.loseNextPatchResponse();
	await store.completeMeasurements(bindings, snapshot, measuringRun);
	assert.deepEqual(fixture.archive(), [snapshot]);
	const [adopted] = await store.read(tuple);
	assert.match(adopted.adoptedArchiveSha256, /^[a-f0-9]{64}$/u);
	const patches = fixture.patchCount();
	await store.completeMeasurements(bindings, snapshot, measuringRun);
	assert.equal(fixture.patchCount(), patches);

	// A later run measures again; it neither adopts nor restores another run's result.
	const later = await store.startAttempt(tuple, {
		...origin,
		run: "125",
		validationId: "validation-later",
	});
	const laterRun = { run: "125", attempt: "1" };
	await assert.rejects(
		store.completeMeasurements(bindings, snapshot, laterRun),
		/PREFLIGHT_ATTEMPT_ADOPTION_RUN_MISMATCH/u,
	);
	await assert.rejects(
		store.completeMeasurements(
			[{ tuple, attemptId: later.attemptId }],
			snapshot,
			laterRun,
		),
		/PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED/u,
	);
	assert.deepEqual(await store.read(tuple), [adopted, later]);
});

test("adoption rejects another App source, capacity receipt, outcome, image digest or configuration", async () => {
	const fixture = secret();
	const store = createPreflightAttemptStore(fixture.request);
	const measured = await passedMeasurement(store, tuple);
	const snapshot = adoptionSnapshot([measured]);
	const failed = { ...tuple, sessionCompute: "eci" };
	const failedAttempt = await store.startAttempt(failed, {
		...origin,
		validationId: "validation-failed",
	});
	await store.recordTerminal(failed, failedAttempt.attemptId, {
		outcome: "failed",
	});
	const unknown = { ...tuple, templateId: "pi", driver: "pi" };
	const unknownAttempt = await store.startAttempt(unknown, {
		...origin,
		validationId: "validation-unknown",
	});
	const capacityPath = `evidence/capacity/${measured.capacitySha256}.json`;
	const missingCapacity = structuredClone(snapshot);
	delete missingCapacity.files[capacityPath];
	const otherCapacity = structuredClone(snapshot);
	otherCapacity.files[capacityPath] = Buffer.from("{}").toString("base64");
	const binding = { tuple, attemptId: measured.attemptId };
	const unchanged = fixture.data();
	for (const [name, bindings, archive, code] of [
		[
			"App source",
			[binding],
			{ ...snapshot, source: "9".repeat(40) },
			/PREFLIGHT_ATTEMPT_ARCHIVE_SOURCE_MISMATCH/u,
		],
		[
			"missing capacity receipt",
			[binding],
			missingCapacity,
			/PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED/u,
		],
		[
			"other capacity bytes",
			[binding],
			otherCapacity,
			/PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED/u,
		],
		[
			"failed outcome",
			[{ tuple: failed, attemptId: failedAttempt.attemptId }],
			snapshot,
			/PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED/u,
		],
		[
			"missing outcome",
			[{ tuple: unknown, attemptId: unknownAttempt.attemptId }],
			snapshot,
			/PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED/u,
		],
		[
			"image digest",
			[
				{
					...binding,
					tuple: { ...tuple, imageDigest: `sha256:${"9".repeat(64)}` },
				},
			],
			snapshot,
			/PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED/u,
		],
		[
			"configuration",
			[{ ...binding, tuple: { ...tuple, configurationHash: "9".repeat(64) } }],
			snapshot,
			/PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED/u,
		],
	]) {
		await assert.rejects(
			store.completeMeasurements(bindings, archive, measuringRun),
			code,
			name,
		);
		assert.deepEqual(fixture.data(), unchanged, name);
	}
});

test("adoption rejects a candidate that expires before the archive write and keeps the Secret unchanged", async () => {
	const hour = 60 * 60 * 1000;
	// The retained measurement and the full diff can outlast the candidate; each write checks it again.
	for (const [elapsed, adopted] of [
		[hour - 60_000, false],
		[hour - 61_000, true],
	]) {
		const time = clock();
		const fixture = secret();
		const store = createPreflightAttemptStore(fixture.request, {
			now: time.now,
		});
		const measured = await passedMeasurement(store, tuple);
		const snapshot = adoptionSnapshot([measured]);
		const validatedAt = time.now();
		snapshot.files["api/template-validation-codex.json"] = Buffer.from(
			JSON.stringify({
				schemaVersion: 2,
				kind: "adopted-template-validation",
				candidate: { validatedAt, validUntil: validatedAt + hour },
				adoption: {
					adoptedAt: validatedAt,
					provenance: { candidateFileSha256: "6".repeat(64) },
				},
			}),
		).toString("base64");
		const bindings = [{ tuple, attemptId: measured.attemptId }];
		const unchanged = fixture.data();
		time.advance(elapsed);
		if (adopted) {
			await store.completeMeasurements(bindings, snapshot, measuringRun);
			assert.deepEqual(fixture.archive(), [snapshot]);
			continue;
		}
		await assert.rejects(
			store.completeMeasurements(bindings, snapshot, measuringRun),
			/PREFLIGHT_ATTEMPT_CANDIDATE_EXPIRED/u,
		);
		assert.deepEqual(fixture.data(), unchanged);
		const [attempt] = await store.read(tuple);
		assert.equal(attempt.terminal.outcome, "passed");
		assert.equal(attempt.adoptedArchiveSha256, undefined);
	}
});

test("protected archive admission reads the ledger once for supported batch sizes", async (t) => {
	for (const count of [27, 64, 65, 102, 103, 128, 129]) {
		await t.test(`${count} distinct bindings`, async () => {
			const commands = [];
			const fixture = secret();
			const store = createPreflightAttemptStore((args, input) => {
				commands.push(args[0]);
				return fixture.request(args, input);
			});
			const bindings = measurementBatch(
				count,
				count === 27 ? "acs" : "eci",
			).map((tuple, index) => ({
				tuple,
				attemptId: `attempt-${index + 1}`,
			}));
			assert.equal(
				new Set(bindings.map(({ tuple }) => measurementTupleKey(tuple))).size,
				count,
			);
			await assert.rejects(
				store.completeMeasurements(
					bindings,
					{
						source: measurementAppSource,
						capacity: "2".repeat(64),
						files: {},
					},
					measuringRun,
				),
				(error) => {
					assert.deepEqual(
						{ message: error.message, commands },
						{
							message: "PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED",
							commands: count === 129 ? [] : ["get"],
						},
					);
					return true;
				},
			);
		});
	}
});

test("complete capacity batches are adopted atomically with one archive", async (t) => {
	const encode = (value) =>
		Buffer.from(JSON.stringify(value)).toString("base64");
	for (const count of [102, 103, 128]) {
		await t.test(`${count} complete bindings`, async () => {
			const fixture = secret();
			const commands = [];
			const request = (args, input) => {
				commands.push(args[0]);
				return fixture.request(args, input);
			};
			const store = createPreflightAttemptStore(request);
			const batch = measurementBatch(count);
			const snapshot = {
				source: measurementAppSource,
				capacity: "2".repeat(64),
				files: {
					"worker/execution-capacity-profiles.json": encode(
						batch.map(({ templateId, resourceHash, sessionCompute }) => ({
							templateId,
							resourceHash,
							sessionCompute,
						})),
					),
				},
			};
			const bindings = [];
			for (const [index, measured] of batch.entries()) {
				const id = index + 1;
				const validationId = `batch-validation-${id}`;
				const { attemptId } = await store.startAttempt(measured, {
					...origin,
					validationId,
					evidenceRef: `run-123-attempt-1:pod-${id}`,
					tool: {
						sourceSha: "b".repeat(40),
						treeSha: "c".repeat(40),
						protocolVersion: 1,
					},
				});
				const outcome = { ...measured, executionId: validationId };
				const candidate = encode({ ...outcome, validUntil: 2_000_000_000_000 });
				const capacity = encode({ ...outcome, capacityObserved: true });
				const capacitySha256 = sha(Buffer.from(capacity, "base64"));
				await store.recordTerminal(measured, attemptId, {
					outcome: "passed",
					candidateSha256: sha(Buffer.from(candidate, "base64")),
					capacitySha256,
				});
				snapshot.files[`evidence/capacity/${capacitySha256}.json`] = capacity;
				if (index < 4) {
					const templateId = measured.templateId;
					snapshot.files[`api/template-validation-${templateId}.json`] = encode(
						{ ...outcome, passed: true },
					);
					snapshot.files[
						`evidence/template-validation/${templateId}/candidate.json`
					] = candidate;
					snapshot.files[
						`evidence/template-validation/${templateId}/preflight.json`
					] = encode({ ...outcome, modelId: "batch-model" });
				}
				bindings.push({ tuple: measured, attemptId });
			}
			if (count === 103) {
				const reject = async (adoptions, result, error, expected) => {
					commands.length = 0;
					await assert.rejects(
						store.completeMeasurements(adoptions, result, measuringRun),
						error,
					);
					assert.deepEqual(commands, expected);
					assert.deepEqual(fixture.archive(), []);
				};
				const last = bindings.at(-1);
				const earlier = bindings.slice(0, -1);
				const archiveUnconfirmed = /PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED/u;
				await reject(
					[...earlier, bindings[0]],
					snapshot,
					archiveUnconfirmed,
					[],
				);
				await reject(
					[
						...earlier,
						{ ...last, tuple: { ...last.tuple, appSource: "f".repeat(40) } },
					],
					snapshot,
					/PREFLIGHT_ATTEMPT_ARCHIVE_SOURCE_MISMATCH/u,
					[],
				);
				await reject(
					[...earlier, { ...last, attemptId: "foreign-attempt" }],
					snapshot,
					archiveUnconfirmed,
					["get"],
				);
				const incomplete = structuredClone(snapshot);
				const [lastAttempt] = await store.read(last.tuple);
				delete incomplete.files[
					`evidence/capacity/${lastAttempt.terminal.capacitySha256}.json`
				];
				await reject(bindings, incomplete, archiveUnconfirmed, ["get"]);
				fixture.conflictOnNextPatch();
				fixture.loseNextPatchResponse();
			}
			const measured = [];
			for (const item of batch) measured.push(await store.read(item));

			commands.length = 0;
			await store.completeMeasurements(bindings, snapshot, measuringRun);
			assert.deepEqual(
				commands,
				count === 103
					? ["get", "patch", "get", "patch", "get"]
					: ["get", "patch", "get"],
			);
			assert.deepEqual(fixture.archive(), [snapshot]);
			const restarted = createPreflightAttemptStore(request);
			const archives = new Set();
			for (const [index, item] of batch.entries()) {
				const [{ adoptedArchiveSha256, ...attempt }] =
					await restarted.read(item);
				assert.deepEqual([attempt], measured[index]);
				archives.add(adoptedArchiveSha256);
			}
			assert.equal(archives.size, 1);
			assert.match([...archives][0], /^[a-f0-9]{64}$/u);

			commands.length = 0;
			await restarted.completeMeasurements(bindings, snapshot, measuringRun);
			assert.deepEqual(commands, ["get"]);
		});
	}
});

test("two tuples and their shared archive are adopted together after an interrupted adoption", async () => {
	const fixture = secret();
	const store = createPreflightAttemptStore(fixture.request);
	const first = await passedMeasurement(store, tuple);
	const other = { ...tuple, sessionCompute: "eci" };
	const { attemptId } = await store.startAttempt(other, {
		...origin,
		validationId: "validation-other",
	});
	const capacity = Buffer.from("{}").toString("base64");
	const capacitySha256 = sha("{}");
	const snapshot = adoptionSnapshot([first, { capacity, capacitySha256 }]);
	const bindings = [
		{ tuple, attemptId: first.attemptId },
		{ tuple: other, attemptId },
	];
	await assert.rejects(
		store.completeMeasurements(bindings, snapshot, measuringRun),
		/PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED/u,
	);
	assert.deepEqual(fixture.archive(), []);
	assert.equal((await store.read(tuple))[0].adoptedArchiveSha256, undefined);

	await store.recordTerminal(other, attemptId, {
		outcome: "passed",
		candidateSha256: "7".repeat(64),
		capacitySha256,
	});
	fixture.loseNextPatchResponse();
	await store.completeMeasurements(bindings, snapshot, measuringRun);
	const restarted = createPreflightAttemptStore(fixture.request);
	assert.deepEqual(fixture.archive(), [snapshot]);
	const [measured] = await restarted.read(tuple);
	const [otherMeasured] = await restarted.read(other);
	assert.match(measured.adoptedArchiveSha256, /^[a-f0-9]{64}$/u);
	assert.equal(
		otherMeasured.adoptedArchiveSha256,
		measured.adoptedArchiveSha256,
	);
});

test("stale preflight Pods are reclaimed by label in the protected preflight namespace only", () => {
	const pod = (name, metadata = {}) => ({
		metadata: {
			name,
			namespace: "agent-infra",
			uid: `uid-${name}`,
			labels: {
				"agent-infra.validation-scope": "isolated-template-real-model",
			},
			...metadata,
		},
	});
	const items = [
		pod("ack-preflight-codex-ea6c27f5"),
		pod("sandbox-preflight-1234abcd"),
		pod("ack-preflight-claude-11111111", { namespace: "agent-infra-staging" }),
		pod("ack-preflight-pi-22222222", {
			labels: { "agent-infra.validation-scope": "business" },
		}),
		pod("agent-runtime-worker-0"),
		pod("ack-preflight-opencode-33333333", {
			deletionTimestamp: "2026-12-11T00:00:00Z",
		}),
		pod("ack-preflight-codex-44444444"),
	];
	const calls = [];
	const result = reclaimStalePreflightPods((args, input) => {
		calls.push([args, input && JSON.parse(input)]);
		if (args[0] === "get") return JSON.stringify({ items });
		if (args.at(-3).endsWith("/ack-preflight-codex-44444444"))
			throw new Error("precondition failed");
		return "";
	});
	assert.deepEqual(result, { deleted: 2, failed: 1 });
	assert.deepEqual(calls, [
		[
			[
				"get",
				"pods",
				"-l",
				"agent-infra.validation-scope=isolated-template-real-model",
				"-o",
				"json",
			],
			undefined,
		],
		...[
			"ack-preflight-codex-ea6c27f5",
			"sandbox-preflight-1234abcd",
			"ack-preflight-codex-44444444",
		].map((name) => [
			[
				"delete",
				"--raw",
				`/api/v1/namespaces/agent-infra/pods/${name}`,
				"-f",
				"-",
			],
			{
				apiVersion: "v1",
				kind: "DeleteOptions",
				preconditions: { uid: `uid-${name}` },
			},
		]),
	]);
	assert.throws(
		() => reclaimStalePreflightPods(() => JSON.stringify({ kind: "Status" })),
		/PREFLIGHT_POD_RECLAIM_UNAVAILABLE/u,
	);
});

test("the ledger rejects receiver probe state and unknown formats", async () => {
	const key = measurementTupleKey(tuple);
	const attempt = { attemptId: "attempt-1", startedAt: Date.now(), origin };
	for (const [name, records, schemaVersion] of [
		[
			"a receiver probe",
			{
				[key]: {
					attempts: [
						{
							...attempt,
							receiverProbe: { denialSha256: "1".repeat(64) },
						},
					],
				},
			},
			2,
		],
		["attempts in version 1", { [key]: { attempts: [attempt] } }, 1],
		[
			"an adopted failure",
			{
				[key]: {
					attempts: [
						{
							...attempt,
							terminal: { outcome: "failed" },
							adoptedArchiveSha256: "1".repeat(64),
						},
					],
				},
			},
			2,
		],
		["a future version", {}, 3],
	]) {
		const fixture = secret();
		fixture.seed({ ...boundaryRecords(), ...records }, schemaVersion);
		const store = createPreflightAttemptStore(fixture.request);
		await assert.rejects(
			store.read(tuple),
			/PREFLIGHT_ATTEMPT_STORE_INVALID/u,
			name,
		);
		await assert.rejects(
			store.startAttempt(tuple, { ...origin, validationId: "validation-2" }),
			/PREFLIGHT_ATTEMPT_STORE_INVALID/u,
			name,
		);
		// An Apply that reuses archived results sizes the archive with this check (ADR-0065).
		assert.throws(
			() => preflightResultByteLimit(fixture.data()),
			/PREFLIGHT_ATTEMPT_STORE_INVALID/u,
			name,
		);
	}
});

test("version 1 records stay readable and verbatim, and none of them blocks a new attempt", async () => {
	const installation = {
		clusterUid: tuple.clusterUid,
		namespaceUid: tuple.namespaceUid,
		installationId: tuple.installationId,
	};
	const rangeKey = (scope) =>
		sha(
			JSON.stringify([
				"legacy-unknown-range",
				scope.clusterUid,
				scope.namespaceUid,
				scope.installationId,
				scope.appSource ?? null,
				scope.templateId ?? null,
				...(scope.imageDigest !== undefined ||
				scope.sessionCompute !== undefined
					? [scope.imageDigest ?? null, scope.sessionCompute ?? null]
					: []),
			]),
		);
	const legacy = (outcome, fields = {}) => ({
		boundaryRef: productionPreflightCutoverBoundary,
		evidenceSha256: "e".repeat(64),
		outcome,
		...fields,
	});
	const retirementScope = {
		...installation,
		appSource: tuple.appSource,
		templateId: tuple.templateId,
		imageDigest: tuple.imageDigest,
	};
	const retirement = {
		podUid: "legacy-receiver",
		plan: {
			run: "47792421334",
			attempt: "1",
			executorSha: "c".repeat(40),
			id: "2",
			digest: `sha256:${"d".repeat(64)}`,
		},
		applyRun: "47792421334",
	};
	const range = { ...installation, appSource: tuple.appSource };
	const unknownTuple = { ...tuple, sessionCompute: "eci" };
	const key = measurementTupleKey(tuple);
	const unknownKey = measurementTupleKey(unknownTuple);
	const original = {
		...boundaryRecords(),
		[sha(
			JSON.stringify([
				"legacy-receiver-retirement",
				rangeKey(retirementScope),
				retirement.podUid,
			]),
		)]: {
			legacy: legacy("unknown", { history: [retirement.plan] }),
			scope: retirementScope,
			retirement,
		},
		[rangeKey(range)]: { legacy: legacy("unknown"), scope: range },
		[unknownKey]: { legacy: legacy("unknown", { original: origin }) },
		[key]: {
			legacy: legacy("no-prior-attempt"),
			attempt: { reservationRef: "version-1-reservation", origin },
		},
	};
	const fixture = secret(original);
	const store = createPreflightAttemptStore(fixture.request);
	assert.deepEqual(await store.read(tuple), []);
	assert.deepEqual((await store.admission([tuple, unknownTuple])).limited, []);
	const measured = await store.startAttempt(tuple, {
		...origin,
		run: "500",
		validationId: "validation-after-version-1",
	});
	const remeasured = await store.startAttempt(unknownTuple, {
		...origin,
		run: "500",
		validationId: "validation-after-unknown",
	});
	const { schemaVersion, records } = fixture.ledger();
	assert.equal(schemaVersion, 2);
	// #5508 AC-2: the retirement record and the cutover boundary stay readable and verbatim.
	assert.deepEqual(records, {
		...original,
		[key]: { ...original[key], attempts: [measured] },
		[unknownKey]: { ...original[unknownKey], attempts: [remeasured] },
	});
});

const priorExecutor = "52f57b43e0392ea7b3f83c80985d366e7728fec8";
test("an executor without at-least-once measurement rejects the new ledger format", async (t) => {
	const root = fileURLToPath(new URL("..", import.meta.url));
	if (
		spawnSync("git", [
			"-C",
			root,
			"cat-file",
			"-e",
			`${priorExecutor}^{commit}`,
		]).status !== 0
	) {
		t.skip("the prior executor commit is not in this checkout");
		return;
	}
	const directory = realpathSync(
		mkdtempSync(join(tmpdir(), "prior-preflight-executor-")),
	);
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	for (const file of ["preflight-attempts.ts", "preflight-results.ts"])
		writeFileSync(
			join(directory, file),
			execFileSync("git", [
				"-C",
				root,
				"show",
				`${priorExecutor}:deploy/ack/${file}`,
			]),
		);
	const prior = await import(
		pathToFileURL(join(directory, "preflight-attempts.ts")).href
	);
	const fixture = secret();
	const before = prior.createPreflightAttemptStore(fixture.request);
	assert.equal((await before.read(tuple)).status, "legacy-unverified");
	await createPreflightAttemptStore(fixture.request).startAttempt(
		tuple,
		origin,
	);
	await assert.rejects(before.read(tuple), /PREFLIGHT_ATTEMPT_STORE_INVALID/u);
	assert.throws(
		() => prior.preflightResultByteLimit(fixture.data()),
		/PREFLIGHT_ATTEMPT_STORE_INVALID/u,
	);
});

test("a full or unreadable Secret yields no new attempt", async () => {
	let patchCount = 0;
	const full = createPreflightAttemptStore(async (args) => {
		if (args[0] === "patch") patchCount++;
		return JSON.stringify({
			metadata: {
				name: "production-preflight-results",
				uid: "secret-1",
				resourceVersion: "13",
			},
			data: {
				"results.gz": Buffer.alloc(1024 * 1024).toString("base64"),
				[attemptsField]: encodeLedger(boundaryRecords()),
			},
		});
	});
	await assert.rejects(
		full.startAttempt(tuple, origin),
		/PREFLIGHT_ATTEMPT_STORE_FULL/u,
	);
	assert.equal(patchCount, 0);
	const unreadable = createPreflightAttemptStore(() => {
		throw new Error("credentials unavailable");
	});
	await assert.rejects(
		unreadable.startAttempt(tuple, origin),
		/credentials unavailable/u,
	);
	await assert.rejects(
		unreadable.admission([tuple]),
		/credentials unavailable/u,
	);
});

const kubeconfig = process.env.AGENT_INFRA_PREFLIGHT_CAS_KUBECONFIG;
const context = "kind-agent-infra-5192";
const fixedRecoveryApp = process.env.AGENT_INFRA_PREFLIGHT_RECOVERY_APP;
for (const [failure, scenario] of [
	[
		undefined,
		"first measures and records a passed attempt through the Runtime receiver",
	],
	["kubectl-stderr", "captures private stderr from a failed runner subprocess"],
	["journal", "identifies model-facts readback failure after event replay"],
	[
		"render",
		"reports only the fixed code when the selected App render drifts, before any attempt",
	],
	[
		"prepare",
		"records a failed attempt when preparation fails after the registration",
	],
	[
		"attempt-limit",
		"refuses an attempt past the 24-hour limit before any resource or model request",
	],
	[
		"events",
		"records a failed attempt and cleans up when Runtime event readback fails",
	],
	[
		"cleanup",
		"reports the cleanup failure that overrides a Pod readback failure",
	],
])
	test(`the protected production CLI ${scenario}`, {
		skip:
			failure !== "render" &&
			failure !== "prepare" &&
			failure !== "attempt-limit" &&
			!fixedRecoveryApp &&
			"requires the independently checked-out and built App source",
		timeout: 90_000,
	}, async (t) => {
		const directory = realpathSync(
			mkdtempSync(join(tmpdir(), "production-preflight-cli-")),
		);
		t.after(() => rmSync(directory, { recursive: true, force: true }));
		const toolDirectory = fileURLToPath(new URL("..", import.meta.url));
		const git = (source, ...args) =>
			execFileSync("git", ["--no-replace-objects", "-C", source, ...args], {
				encoding: "utf8",
			}).trim();
		const tool = {
			sourceSha: git(toolDirectory, "rev-parse", "HEAD"),
			treeSha: git(toolDirectory, "write-tree"),
			protocolVersion: 1,
		};
		const appDirectory = join(directory, "source");
		const syntheticApp =
			failure === "render" ||
			failure === "prepare" ||
			failure === "attempt-limit";
		let sourceCommit;
		if (syntheticApp)
			sourceCommit = createProtectedPreflightApp(
				appDirectory,
				toolDirectory,
				"modern",
			);
		else {
			sourceCommit = git(fixedRecoveryApp, "rev-parse", "HEAD");
			symlinkSync(fixedRecoveryApp, appDirectory);
		}
		const bin = join(directory, "bin");
		mkdirSync(bin);
		const kubeFixture = fileURLToPath(
			new URL("./support/production-preflight-kubectl.mjs", import.meta.url),
		);
		writeFileSync(
			join(bin, "kubectl"),
			`#!/bin/sh\nexec "${process.execPath}" "${kubeFixture}" "$@"\n`,
			{ mode: 0o700 },
		);
		const target = {
			sourceCommit,
			namespace: "agent-infra",
			clusterUid: "cluster-1",
			namespaceUid: "namespace-1",
			installationId: "installation-1",
		};
		const kubeconfig = join(directory, "no-cluster-kubeconfig");
		const outputDirectory = join(directory, "output");
		const relayKeyFile = join(directory, "relay-input");
		const runtimeServiceTokenFile = join(directory, "service-input");
		writeFileSync(relayKeyFile, `isolated-model-fixture-${randomUUID()}`, {
			mode: 0o600,
		});
		writeFileSync(
			runtimeServiceTokenFile,
			`isolated-service-fixture-${randomUUID()}`,
			{ mode: 0o600 },
		);
		const job = validateTemplatePreflightJob({
			schemaVersion: 1,
			scope: "isolated-template-real-model",
			kubeconfig,
			namespace: target.namespace,
			sourceCommit,
			templateId: "codex",
			driver: "codex",
			protocol: "openai-responses-v1",
			operatorApprovalRef: "synthetic",
			worktree: appDirectory,
			outputDirectory,
			imageReference: `registry.example.test/runtime@${tuple.imageDigest}`,
			imageDigest: tuple.imageDigest,
			modelId: "fixture-model",
			modelOptionId: "fixture:model",
			reasoningLevel: "high",
			configurationRevision: "preflight-fixture-revision",
			runtimeConfigVersion: "fixture-runtime-v1",
			approvedRelayOrigin: "https://relay.example.test",
			grantPrivateKeyFile: join(directory, "unavailable-grant"),
			runtimeServiceTokenFile,
			relayKeyFile,
			transport: "paseo-sdk-pod",
			resourceProfileRef: "codex-fixture",
			storageSize: "1Gi",
			storageClassName: "disk",
			expectedResourceLimits: { cpu: "1", memory: "2Gi" },
			modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
			dnsEgress: [{ ip: "192.0.2.2" }],
			placement: {
				nodeSelector: {
					type: "virtual-kubelet",
					"kubernetes.io/arch": "amd64",
				},
			},
			validationContext: target,
		});
		const measured = measurementTupleForPreflightJob(job, target);
		const protection = join(directory, "preflight-protection.json");
		writeFileSync(
			protection,
			JSON.stringify({
				schemaVersion: 2,
				tool,
				sourceCommit,
				run: origin.run,
				attempt: origin.attempt,
				planSha256: origin.planSha256,
				approvalRef: null,
				authorizationRevision: origin.authorizationRevision,
				measurementKeys: [measurementTupleKey(measured)],
			}),
			{ mode: 0o400 },
		);
		const jobFile = join(directory, "job.json");
		writeFileSync(jobFile, JSON.stringify({ job }), { mode: 0o600 });
		const state = join(directory, "kube.json");
		writeFileSync(
			state,
			JSON.stringify({
				store: {
					metadata: {
						name: "production-preflight-results",
						uid: "preflight-fixture-secret",
						resourceVersion: "1",
					},
					data: { [attemptsField]: encodeLedger(boundaryRecords()) },
				},
				resources: {},
			}),
			{ mode: 0o600 },
		);
		const env = {
			...process.env,
			PATH: `${bin}:${process.env.PATH}`,
			KUBECONFIG: kubeconfig,
			GITHUB_WORKSPACE: toolDirectory,
			GITHUB_SHA: tool.sourceSha,
			GITHUB_RUN_ID: origin.run,
			GITHUB_RUN_ATTEMPT: origin.attempt,
			AGENT_INFRA_PRODUCTION_PHASE: "apply",
			AGENT_INFRA_PRODUCTION_IDENTITY: "direct-oidc",
			AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: tool.treeSha,
			AGENT_INFRA_SOURCE_WORKTREE: appDirectory,
			AGENT_INFRA_RELAY_KEY_FILE: relayKeyFile,
			AGENT_INFRA_PREFLIGHT_PROTECTION_FILE: protection,
			PROTECTED_PREFLIGHT_APP_DRIFT: failure === "render" ? "attestation" : "",
			PROTECTED_PREFLIGHT_FIXTURE: JSON.stringify({
				directory,
				target,
				job,
				measured,
				failure,
			}),
		};
		const kube = (args, input) =>
			execFileSync(
				process.execPath,
				[
					kubeFixture,
					"--kubeconfig",
					kubeconfig,
					"-n",
					"agent-infra-deployer",
					...args,
				],
				{ env, input, encoding: "utf8" },
			);
		const store = createPreflightAttemptStore(kube);
		const script = fileURLToPath(
			new URL("../deploy/ack/template-model-preflight.mjs", import.meta.url),
		);
		const execute = () =>
			promisify(execFile)(
				process.execPath,
				[script, "--production-job", jobFile],
				{ env, timeout: 65_000 },
			);
		const assertDiagnostic = (code) =>
			assert.rejects(execute(), (error) => {
				assert.equal(error.code, 1);
				assert.equal(error.stderr, `${code}\n`);
				assert.doesNotMatch(
					error.stdout,
					/synthetic private|SYNTHETIC_PRIVATE|"status":"passed"/u,
				);
				return true;
			});
		const unchangedResources = () =>
			assert.deepEqual(JSON.parse(readFileSync(state, "utf8")).resources, {});
		const requests = () =>
			JSON.parse(readFileSync(join(directory, "requests.json"), "utf8"));
		if (failure === "attempt-limit") {
			const runs = Array.from({ length: measurementAttemptLimit }, (_, index) =>
				String(91 + index),
			);
			for (const run of runs) {
				const { attemptId } = await store.startAttempt(measured, {
					...origin,
					run,
					validationId: `validation-${run}`,
					principalRef: "production-direct-oidc",
				});
				if (run !== runs.at(-1))
					await store.recordTerminal(measured, attemptId, {
						outcome: "failed",
					});
			}
			const before = await store.read(measured);
			await assertDiagnostic("PREFLIGHT_ATTEMPT_LIMIT_REACHED");
			assert.deepEqual(await store.read(measured), before);
			unchangedResources();
			assert.equal(existsSync(join(directory, "requests.json")), false);
			return;
		}
		if (failure === "render") {
			const before = readFileSync(state, "utf8");
			await assertDiagnostic("PREFLIGHT_PROTECTED_APP_DRIFT");
			// The render comparison runs before this run's attempt is registered (workflow Spec §10.3.4 Apply step 4).
			assert.deepEqual(await store.read(measured), []);
			assert.equal(readFileSync(state, "utf8"), before);
			assert.equal(existsSync(join(directory, "requests.json")), false);
			return;
		}
		if (failure === "prepare") {
			// A leftover identity file stops the preparation after the registration and before any resource.
			mkdirSync(outputDirectory, { mode: 0o700 });
			writeFileSync(
				join(outputDirectory, "owned-resource-identities.json"),
				"{}\n",
				{
					mode: 0o600,
				},
			);
			await assertDiagnostic(
				"ACK_TEMPLATE_PREFLIGHT_POD_PREPARE_ALREADY_EXISTS",
			);
			const [attempt] = await store.read(measured);
			assert.equal(attempt.origin.run, origin.run);
			assert.deepEqual(attempt.terminal, { outcome: "failed" });
			unchangedResources();
			assert.equal(existsSync(join(directory, "requests.json")), false);
			return;
		}
		if (failure === "cleanup" || failure === "kubectl-stderr") {
			await assertDiagnostic(
				failure === "cleanup"
					? "ACK_TEMPLATE_PREFLIGHT_CLEANUP_ALREADY_EXISTS"
					: "ACK_TEMPLATE_PREFLIGHT_ACK_POD_IMAGE_SOURCE_CHECK_CHILD_EXIT",
			);
			const [attempt] = await store.read(measured);
			assert.deepEqual(attempt.terminal, { outcome: "failed" });
			assert.equal(existsSync(join(directory, "requests.json")), false);
			return;
		}
		if (failure === "events" || failure === "journal") {
			await assertDiagnostic(
				failure === "events"
					? "ACK_TEMPLATE_PREFLIGHT_ACTUAL_RUNTIME_EVENTS_SYNTAX_ERROR"
					: "ACK_TEMPLATE_PREFLIGHT_MODEL_FACTS_READBACK_SYNTAX_ERROR",
			);
			const [attempt] = await store.read(measured);
			assert.deepEqual(attempt.terminal, { outcome: "failed" });
			// This run cleans up its own receiver also after the send.
			unchangedResources();
			assert.deepEqual(requests(), { accepted: 1, rejected: 0 });
			return;
		}
		const completion = await execute();
		assert.equal(
			JSON.parse(completion.stdout.trim().split("\n").at(-1)).status,
			"passed",
		);
		assert.deepEqual(requests(), { accepted: 1, rejected: 0 });
		const [attempt] = await store.read(measured);
		const digest = (name) =>
			createHash("sha256")
				.update(readFileSync(join(outputDirectory, name)))
				.digest("hex");
		assert.deepEqual(attempt.terminal, {
			outcome: "passed",
			candidateSha256: digest("template-validation-codex.candidate.json"),
			capacitySha256: digest("runtime-capacity.receipt.json"),
		});
		assert.equal(
			JSON.parse(
				readFileSync(
					join(outputDirectory, "runtime-capacity.receipt.json"),
					"utf8",
				),
			).computeInstanceId,
			"eci-fixture",
		);
		assert.deepEqual(
			JSON.parse(
				readFileSync(
					join(
						dirname(protection),
						"preflight-adoptions",
						`${measurementTupleKey(measured)}.json`,
					),
					"utf8",
				),
			),
			{ tuple: measured, attemptId: attempt.attemptId },
		);
		unchangedResources();
	});

test("independent workflows contend on one persisted Kubernetes Secret", {
	skip: !kubeconfig && "requires the isolated agent-infra-5192 kind cluster",
}, async (t) => {
	const namespace = `preflight-cas-${randomUUID().slice(0, 8)}`;
	const kubeArgs = [
		"--kubeconfig",
		kubeconfig,
		"--context",
		context,
		"-n",
		namespace,
	];
	const kubectl = (args, input) =>
		execFileSync("kubectl", [...kubeArgs, ...args], {
			encoding: "utf8",
			input,
		});
	assert.equal(kubectl(["config", "current-context"]).trim(), context);
	kubectl(["create", "namespace", namespace]);
	t.after(() =>
		kubectl([
			"delete",
			"namespace",
			namespace,
			"--ignore-not-found",
			"--wait=false",
		]),
	);
	const archive = Buffer.from("existing-cache").toString("base64");
	kubectl(
		["create", "-f", "-"],
		JSON.stringify({
			apiVersion: "v1",
			kind: "Secret",
			metadata: { name: "production-preflight-results", namespace },
			data: {
				"results.gz": archive,
				[attemptsField]: encodeLedger(boundaryRecords()),
			},
		}),
	);
	const run = promisify(execFile);
	const module = new URL("../deploy/ack/preflight-attempts.ts", import.meta.url)
		.href;
	const child = async (runId) =>
		JSON.parse(
			(
				await run(
					process.execPath,
					[
						"--input-type=module",
						"-e",
						`
		import { execFileSync } from "node:child_process";
		import { createPreflightAttemptStore } from ${JSON.stringify(module)};
		const [kubeArgs, tuple, origin] = JSON.parse(process.argv[1]);
		const kubectl = (args, input) => execFileSync("kubectl", [...kubeArgs, ...args], {encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"]});
		const store = createPreflightAttemptStore(kubectl);
		process.stdout.write(JSON.stringify(await store.startAttempt(tuple, origin)));
	`,
						JSON.stringify([
							kubeArgs,
							tuple,
							{ ...origin, run: runId, validationId: `validation-${runId}` },
						]),
					],
					{ timeout: 15_000 },
				)
			).stdout,
		);
	// Each run registers its own attempt; neither write overwrites the other.
	const results = await Promise.all([child("401"), child("402")]);
	assert.notEqual(results[0].attemptId, results[1].attemptId);
	const stored = await createPreflightAttemptStore(kubectl).read(tuple);
	assert.deepEqual(
		stored.map(({ attemptId }) => attemptId).sort(),
		results.map(({ attemptId }) => attemptId).sort(),
	);
	const secretObject = JSON.parse(
		kubectl(["get", "secret", "production-preflight-results", "-o", "json"]),
	);
	assert.equal(secretObject.data["results.gz"], archive);
});

test("protected rendering verifies the selected native App contract and keeps SDK rendering exact", async (t) => {
	const tool = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
	const git = (...args) =>
		execFileSync("git", args, { cwd: tool, encoding: "utf8" }).trim();
	const toolSource = {
		sourceSha: git("rev-parse", "HEAD"),
		treeSha: git("write-tree"),
		protocolVersion: 1,
	};
	for (const contract of [
		"legacy",
		"modern",
		"sdk",
		"unsupported",
		"missing-module",
		"missing-export",
		"import-failure",
	]) {
		await t.test(contract, async (scenario) => {
			const directory = realpathSync(
				mkdtempSync(join(tmpdir(), "protected-app-render-")),
			);
			scenario.after(() => rmSync(directory, { recursive: true, force: true }));
			const worktree = join(directory, "source");
			const sourceCommit = createProtectedPreflightApp(
				worktree,
				tool,
				contract === "sdk" ? "modern" : contract,
			);
			const proof = join(directory, "proof.json");
			const job = {
				schemaVersion: 1,
				scope: "isolated-template-real-model",
				templateId: "claude",
				driver: "claude",
				protocol: "anthropic-messages-v1",
				imageReference: "registry.example.test/runtime@" + tuple.imageDigest,
				imageDigest: tuple.imageDigest,
				modelId: "fixture-model",
				modelOptionId: "fixture:model",
				reasoningLevel: "high",
				configurationRevision: "fixture-revision",
				runtimeConfigVersion: "fixture-v1",
				operatorApprovalRef: "synthetic",
				approvedRelayOrigin: "https://relay.example.test",
				expectedResourceLimits: { cpu: "1", memory: "2Gi" },
				placement: {
					nodeSelector: {
						type: "virtual-kubelet",
						"kubernetes.io/arch": "amd64",
					},
				},
				outputDirectory: directory,
				grantPrivateKeyFile: join(directory, "no-grant"),
				runtimeServiceTokenFile: join(directory, "no-token"),
				namespace: "agent-infra",
				sourceCommit,
				worktree,
				kubeconfig: join(directory, "no-cluster"),
				relayKeyFile: join(directory, "no-relay"),
				...(contract === "sdk" && {
					templateId: "codex",
					driver: "codex",
					protocol: "openai-responses-v1",
					transport: "paseo-sdk-pod",
					resourceProfileRef: "codex-fixture",
					storageSize: "1Gi",
					storageClassName: "disk",
					modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
					dnsEgress: [{ ip: "192.0.2.2" }],
					validationContext: {
						namespace: "agent-infra",
						sourceCommit,
						clusterUid: "cluster",
						namespaceUid: "namespace",
						installationId: "installation",
					},
				}),
			};
			const env = {
				AGENT_INFRA_PRODUCTION_PHASE: "apply",
				AGENT_INFRA_PRODUCTION_IDENTITY: "direct-oidc",
				AGENT_INFRA_PREFLIGHT_PROTECTION_FILE: proof,
				AGENT_INFRA_SOURCE_WORKTREE: worktree,
				AGENT_INFRA_RELAY_KEY_FILE: job.relayKeyFile,
				KUBECONFIG: job.kubeconfig,
				GITHUB_WORKSPACE: tool,
				GITHUB_SHA: toolSource.sourceSha,
				GITHUB_RUN_ID: "17",
				GITHUB_RUN_ATTEMPT: "1",
				AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: toolSource.treeSha,
				PROTECTED_PREFLIGHT_APP_DRIFT: "",
			};
			const before = Object.fromEntries(
				Object.keys(env).map((key) => [key, process.env[key]]),
			);
			Object.assign(process.env, env);
			scenario.after(() => {
				for (const [key, value] of Object.entries(before)) {
					if (value === undefined) delete process.env[key];
					else process.env[key] = value;
				}
			});
			const writeProof = (source = sourceCommit, tool = toolSource) =>
				writeFileSync(
					proof,
					JSON.stringify({
						schemaVersion: 2,
						sourceCommit: source,
						tool,
						run: "17",
						attempt: "1",
						measurementKeys: [],
					}),
					{ mode: 0o600 },
				);
			writeProof();
			const render = (requestedJob = job) =>
				runProtectedDeployedTemplate(
					{ job: requestedJob },
					{
						validate: validateTemplatePreflightJob,
						prepare: prepareDeployedTemplatePreflightJob,
						render: renderTemplatePreflightPod,
						async execute(planned, _compute, app) {
							assert.equal(planned.sourceCommit, requestedJob.sourceCommit);
							assert.equal(planned.imageDigest, requestedJob.imageDigest);
							assert.equal(planned.protocol, requestedJob.protocol);
							return app.render({
								job: planned,
								owner: "source-fixture",
								publicKey: "synthetic-key",
								modelConfig: "{}",
								serviceToken: "synthetic-token",
							});
						},
					},
				);
			if (
				[
					"unsupported",
					"missing-module",
					"missing-export",
					"import-failure",
				].includes(contract)
			) {
				await assert.rejects(render(), {
					message: "PREFLIGHT_PROTECTED_APP_UNSUPPORTED",
				});
				return;
			}
			const output = await render();
			const envName =
				contract === "sdk" ? "SESSION_SCOPE" : "CONTAINER_BOUNDARY_SCOPE";
			const scope = output.pod.spec.containers[0].env.find(
				({ name }) => name === "AGENT_INFRA_RUNTIME_" + envName,
			).value;
			assert.equal(
				scope,
				contract === "legacy"
					? "ack-preflight-claude-source-f"
					: contract === "sdk"
						? "template-validation-agent-codex-source-f:ack-preflight-codex-source-f"
						: "template-validation-agent-claude-source-f:ack-preflight-claude-source-f",
			);
			for (const field of contract === "sdk"
				? ["attestation", "resources"]
				: [
						"name",
						"agent",
						"owner",
						"scope",
						"other-contract",
						"attestation",
						"key",
						"source",
						"config",
						"image",
						"resources",
					]) {
				process.env.PROTECTED_PREFLIGHT_APP_DRIFT = field;
				await assert.rejects(
					render(),
					{ message: "PREFLIGHT_PROTECTED_APP_DRIFT" },
					field,
				);
			}
			if (contract === "modern") {
				process.env.PROTECTED_PREFLIGHT_APP_DRIFT = "";
				const wrongSource = "e".repeat(40);
				writeProof(wrongSource);
				await assert.rejects(render({ ...job, sourceCommit: wrongSource }), {
					message: "PREFLIGHT_PROTECTED_APP_DRIFT",
				});
				const wrongTree = "e".repeat(40);
				writeProof(sourceCommit, { ...toolSource, treeSha: wrongTree });
				process.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE = wrongTree;
				await assert.rejects(render(), {
					message: "PREFLIGHT_PROTECTED_TOOL_DRIFT",
				});
			}
		});
	}
});

test("the bound Runtime recognizes V4 submit and event reads before a measurement sends", async (t) => {
	const routes = [];
	let routeFailure = false;
	const runtime = createServer(async (request, response) => {
		assert.equal(request.method, "POST");
		let body = "";
		for await (const data of request) body += data;
		assert.equal(body, "null");
		routes.push(request.url);
		const supported = !(routeFailure && request.url.endsWith("/events/read"));
		response.writeHead(supported ? 400 : 404, {
			"content-type": "application/json",
		});
		response.end(
			JSON.stringify({
				schemaVersion: 1,
				code: supported ? "RUNTIME_REQUEST_INVALID" : "NOT_FOUND",
			}),
		);
	});
	await new Promise((resolve) => runtime.listen(0, "127.0.0.1", resolve));
	t.after(() => runtime.close());
	const origin = `http://127.0.0.1:${runtime.address().port}`;
	await requireProtectedRuntimeV4(origin, "synthetic-runtime-probe");
	assert.deepEqual(routes, [
		"/internal/runtime/v4/turns",
		"/internal/runtime/v4/events/read",
	]);
	routeFailure = true;
	await assert.rejects(
		requireProtectedRuntimeV4(origin, "synthetic-runtime-probe"),
		/PREFLIGHT_RUNTIME_PROTOCOL_UNSUPPORTED/u,
	);
});

test("the actual Runtime verifier rejects a stale writer even when its service token still works", async (t) => {
	const { createProductionPreflightSigningKey } = await import(
		"../deploy/ack/template-preflight-production.ts"
	);
	const { createRuntimeExecutionKeyDeliveryValidatorV4 } = await import(
		"../packages/agent-runtime/dist/index.mjs"
	);
	const { createWorkerRuntimeGrantSignerV4 } = await import(
		"../apps/platform-worker/src/runtime-grant-signer-v4.ts"
	);
	const trustedKey = createProductionPreflightSigningKey();
	const staleKey = createProductionPreflightSigningKey();
	const claimsIdentity = {
		issuer: "ack-template-validation",
		workerId: "ack-template-validator",
		keyId: "ack-validation-v1",
	};
	const validator = createRuntimeExecutionKeyDeliveryValidatorV4(
		new Map([[claimsIdentity.keyId, createPublicKey(trustedKey)]]),
		{
			expectedIssuer: claimsIdentity.issuer,
			expectedWorkerId: claimsIdentity.workerId,
		},
	);
	const operationId = "protected-local-execution";
	const frozen = {
		requestId: randomUUID(),
		traceId: randomUUID(),
		principal: { kind: "application", id: "validation-application" },
		executionSource: "eval",
		channelId: "isolated-template-validation",
		agentId: "validation-agent",
		conversationId: "validation-session",
		executionId: operationId,
		turnId: "validation-turn",
		sessionGeneration: 1,
		hostSessionRef: null,
		operation: {
			kind: "execution",
			id: operationId,
			deliveryFence: 1,
			executionDeliveryFence: 1,
		},
		keyBinding: {
			purpose: "agent-default",
			subjectId: "validation-agent",
			ciphertextRef: "synthetic-readback-ref",
			version: 1,
		},
	};
	const unsigned = {
		schemaVersion: 4,
		...frozen,
		input: { text: "READY", attachments: [] },
		selection: {
			schemaVersion: 1,
			modelOptionId: "check:model",
			reasoningLevel: "high",
		},
		grant: {
			schemaVersion: 4,
			format: "runtime-execution-jws",
			token: "unsigned.unsigned.unsigned",
		},
	};
	const request = (privateKey) => {
		const signer = createWorkerRuntimeGrantSignerV4({
			...claimsIdentity,
			privateKey,
		});
		const grant = signer.sign(unsigned, "original-validation-authorization");
		const claims = signer.verify(grant);
		return {
			businessRequest: { ...unsigned, grant },
			privateKeyField: {
				schemaVersion: 1,
				context: {
					...frozen,
					grantId: claims.grantId,
					requestDigest: claims.requestDigest,
				},
				keyDelivery: { relayKey: "synthetic-local-relay-value" },
			},
		};
	};
	const serviceToken = randomUUID();
	let authorizedSubmissions = 0;
	let rejectedAtVerifier = 0;
	const runtime = createServer(async (incoming, response) => {
		assert.equal(incoming.url, "/internal/runtime/v4/turns");
		if (incoming.headers.authorization !== `Bearer ${serviceToken}`) {
			response.writeHead(401).end();
			return;
		}
		let raw = "";
		for await (const data of incoming) raw += data;
		try {
			const verified = await validator(JSON.parse(raw));
			assert.equal(verified.request.operation.id, operationId);
			authorizedSubmissions++;
			response.writeHead(200).end();
		} catch {
			rejectedAtVerifier++;
			response
				.writeHead(403, { "content-type": "application/json" })
				.end(
					JSON.stringify({ schemaVersion: 1, code: "RUNTIME_GRANT_INVALID" }),
				);
		}
	});
	await new Promise((resolve) => runtime.listen(0, "127.0.0.1", resolve));
	t.after(() => runtime.close());
	const submit = (body) =>
		fetch(
			`http://127.0.0.1:${runtime.address().port}/internal/runtime/v4/turns`,
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${serviceToken}`,
				},
				body: JSON.stringify(body),
			},
		);
	const stale = await submit(request(staleKey));
	assert.equal(stale.status, 403);
	assert.equal((await stale.json()).code, "RUNTIME_GRANT_INVALID");
	assert.equal(rejectedAtVerifier, 1);
	assert.equal((await submit(unsigned)).status, 403);
	assert.equal(authorizedSubmissions, 0);
	assert.equal((await submit(request(trustedKey))).status, 200);
	assert.equal(authorizedSubmissions, 1);
});

test("#5785 recovery does not adopt measurements after a late results PATCH", async () => {
	const fixture = secret();
	let lateWrite;
	const request = async (args) => {
		if (args[0] === "patch" && lateWrite) {
			const patch = lateWrite;
			lateWrite = undefined;
			await fixture.request(patch);
		}
		return fixture.request(args);
	};
	const store = createPreflightAttemptStore(request);
	const measured = await passedMeasurement(store, tuple);
	const snapshot = adoptionSnapshot([measured]);
	const expected = JSON.parse(
		await request(["get", "secret", preflightResultSecret, "-o", "json"]),
	);
	const stale = { ...snapshot, capacity: "7".repeat(64) };
	const directory = mkdtempSync(join(tmpdir(), "late-results-"));
	try {
		const file = join(directory, "patch.json");
		writeFileSync(
			file,
			JSON.stringify([
				{ op: "test", path: "/metadata/uid", value: expected.metadata.uid },
				{
					op: "test",
					path: "/metadata/resourceVersion",
					value: expected.metadata.resourceVersion,
				},
				{
					op: "add",
					path: "/data",
					value: {
						...expected.data,
						"results.gz": gzipSync(JSON.stringify([stale])).toString("base64"),
					},
				},
			]),
		);
		lateWrite = [
			"patch",
			"secret",
			preflightResultSecret,
			"--type=json",
			"--patch-file",
			file,
		];
		const patches = fixture.patchCount();
		await assert.rejects(
			store.completeMeasurements(
				[{ tuple, attemptId: measured.attemptId }],
				snapshot,
				measuringRun,
				undefined,
				expected,
			),
			/PREFLIGHT_ATTEMPT_STORE_MOVED/u,
		);
		assert.equal(fixture.patchCount() - patches, 2);
		assert.deepEqual(fixture.archive(), [stale]);
		assert.equal((await store.read(tuple))[0].adoptedArchiveSha256, undefined);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("#5785 recovery validates every protected measurement origin and selected attempt", async () => {
	const { verifyRecoveryMeasurementChanges } = await import(
		"../deploy/ack/production-baseline-preflight.ts"
	);
	const fixture = secret();
	const store = createPreflightAttemptStore(fixture.request);
	const observed = async () =>
		JSON.parse(await fixture.request(["get", "secret", preflightResultSecret]));
	const prepared = await observed();
	const retained = { ...tuple, budgetHash: "f".repeat(64) };
	const keys = [measurementTupleKey(tuple), measurementTupleKey(retained)];
	const tool = {
		sourceSha: "a".repeat(40),
		treeSha: "b".repeat(40),
		protocolVersion: 1,
	};
	const proof = {
		run: "123",
		attempt: "1",
		planSha256: "a".repeat(64),
		approvalRef: "approval-123-1",
		authorizationRevision: "b".repeat(64),
		measurementKeys: keys,
		tool,
	};
	const adoptions = [];
	for (const [index, target] of [tuple, retained].entries()) {
		const { attemptId } = await store.startAttempt(target, {
			run: proof.run,
			attempt: proof.attempt,
			planSha256: proof.planSha256,
			approvalRef: proof.approvalRef,
			authorizationRevision: proof.authorizationRevision,
			principalRef: "production-direct-oidc",
			tool,
			validationId: `template-validation-${randomUUID()}`,
			evidenceRef: `run-123-attempt-1:ack-preflight-fixture-${index}`,
		});
		await store.recordTerminal(target, attemptId, {
			outcome: "passed",
			candidateSha256: "c".repeat(64),
			capacitySha256: "d".repeat(64),
		});
		adoptions.push({ tuple: target, attemptId });
	}
	const current = await observed();
	assert.doesNotThrow(() =>
		verifyRecoveryMeasurementChanges(prepared, current, proof, adoptions),
	);
	assert.throws(
		() =>
			verifyRecoveryMeasurementChanges(
				prepared,
				current,
				proof,
				adoptions.slice(1),
			),
		/every protected Plan key/u,
	);
	for (const [property, value] of [
		["approvalRef", null],
		["principalRef", "direct-oidc"],
		["authorizationRevision", "revision-replaced"],
		["evidenceRef", "run-124-attempt-1:ack-preflight-fixture"],
	]) {
		const changed = structuredClone(current);
		const records = decodeLedger(changed.data[attemptsField]);
		records.records[keys[0]].attempts[0].origin[property] = value;
		changed.data[attemptsField] = encodeLedger(
			records.records,
			records.schemaVersion,
		);
		assert.throws(
			() =>
				verifyRecoveryMeasurementChanges(prepared, changed, proof, adoptions),
			/protected Plan/u,
			property,
		);
	}
});
