import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWorkerRuntimeGrantSignerV4 } from "../apps/platform-worker/src/runtime-grant-signer-v4.ts";
import { openPreviewLog } from "../deploy/ack/preview-deploy.ts";
import {
	initialExecutionId,
	initialMeasurement,
	initialTelemetryModelId,
	observeInitialTurn,
} from "../deploy/ack/preview-initial-measurement.ts";
import { p3Deadline } from "../deploy/ack/preview-p3-sequence.ts";
import { templateEventReader } from "../deploy/ack/template-model-preflight-runner.mts";
import { createRuntimeExecutionGrantVerifierV2 } from "../packages/agent-runtime/dist/index.mjs";
import {
	RuntimeOperationFactV2Schema,
	RuntimeOperationResponseV4Schema,
	validateRuntimeEventAccessV4,
} from "../packages/contracts/src/runtime/index.ts";

const sha = (value) => createHash("sha256").update(value).digest("hex");
const model = {
	modelId: "fixture-model",
	modelOptionId: "fixture-option",
	configVersion: "fixture-version",
	reasoningLevel: "high",
};
const now = p3Deadline - 70_000;

function fixture(t) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "p3-results-")));
	const stage = join(root, "preview-template-preflight-p3");
	mkdirSync(stage, { mode: 0o700 });
	const path = join(root, "command.log");
	const fd = openPreviewLog(path);
	const env = process.env;
	process.env = { ...env, AGENT_INFRA_PREVIEW_LOG_FILE: path };
	t.after(() => {
		process.env = env;
		closeSync(fd);
		rmSync(root, { recursive: true, force: true });
	});
	return {
		root,
		stage,
		path,
		fd,
		log: () => readFileSync(path, "utf8"),
		...generateKeyPairSync("ed25519"),
	};
}

function binding(executionId, agentId) {
	return {
		executionId,
		agentId,
		traceId: randomUUID(),
		requestId: randomUUID(),
		principal: { kind: "application", id: "fixture-app" },
		executionSource: "eval",
		channelId: "isolated-template-validation",
		turnId: randomUUID(),
		conversationId: "fixture-conversation",
		sessionGeneration: 1,
		hostSessionRef: null,
		keyBinding: {
			purpose: "agent-default",
			subjectId: agentId,
			version: 1,
			ciphertextRef: "fixture-ref",
		},
		operation: {
			kind: "execution",
			id: executionId,
			deliveryFence: 1,
			executionDeliveryFence: 1,
		},
	};
}

function acceptedTurn(executionId) {
	return RuntimeOperationResponseV4Schema.parse({
		schemaVersion: 4,
		hostSessionRef: "private-host",
		operationId: executionId,
		result: { outcome: "accepted", status: "running" },
	});
}

function fact(id, usage, phase = "completed") {
	return RuntimeOperationFactV2Schema.parse({
		kind: "model",
		operationRef: "private-operation-" + id,
		attemptRef: "private-attempt-" + id,
		model,
		phase,
		...(usage === undefined ? {} : { usage }),
	});
}

// Enter at a synthetic, already accepted response. Only the in-memory
// replay transport is substituted. The original signer and reader run.
function replayFixture(t, templateId = "codex", modelId = model.modelId) {
	const { stage, log, privateKey, publicKey } = fixture(t);
	const job = {
		grantPrivateKeyFile: join(stage, "grant.pem"),
		initialMeasurement: initialMeasurement(publicKey),
		outputDirectory: join(stage, templateId + "-r1"),
		templateId,
		modelId,
		modelOptionId: model.modelOptionId,
		runtimeConfigVersion: model.configVersion,
		reasoningLevel: model.reasoningLevel,
	};
	const executionId = initialExecutionId(job.initialMeasurement);
	const frozen = binding(executionId, "fixture-agent");
	const accepted = acceptedTurn(executionId);
	const authorizationRecordId = randomUUID();
	const issuer = "ack-template-validation";
	const workerId = "ack-template-validator";
	const keyId = "ack-validation-v1";
	const signer = createWorkerRuntimeGrantSignerV4({
		issuer,
		workerId,
		keyId,
		privateKey,
	});
	const verify = createRuntimeExecutionGrantVerifierV2(
		new Map([[keyId, publicKey]]),
	);
	mkdirSync(job.outputDirectory, { mode: 0o700 });
	const original = { frozen, authorizationRecordId, submittedAt: now };
	const bytes =
		JSON.stringify({
			...original,
			initialMeasurement: job.initialMeasurement,
		}) + "\n";
	const intent = join(job.outputDirectory, "submit-intent.json");
	const checkpoint = join(job.outputDirectory, "in-flight.json");
	writeFileSync(intent, bytes, { mode: 0o600 });
	const begin = (response) =>
		observeInitialTurn(
			job,
			sha(bytes),
			JSON.stringify({ ...model, modelId }),
			original,
			response,
		);
	const observation = begin(accepted);
	writeFileSync(checkpoint, JSON.stringify({ ...original, accepted }) + "\n", {
		mode: 0o600,
	});
	const requests = [];
	const read = (reply, authorization = authorizationRecordId) =>
		templateEventReader(
			frozen,
			accepted,
			authorization,
			signer,
			async () => {},
			async (path, request) => {
				assert.equal(path, "/internal/runtime/v4/events/read");
				const verified = verify(request.grant);
				assert.equal(
					verified.claims.authorizationRecordId,
					authorizationRecordId,
				);
				await validateRuntimeEventAccessV4(
					request,
					verified,
					frozen,
					accepted.hostSessionRef,
					{
						expectedIssuer: issuer,
						expectedWorkerId: workerId,
						now: Date.now(),
						trustedOperation: frozen.operation,
					},
				);
				requests.push(request.afterCursor);
				return reply();
			},
			observation,
		);
	const page = (...payloads) => ({
		schemaVersion: 4,
		executionId,
		hostSessionRef: accepted.hostSessionRef,
		events: payloads.map((payload, index) => ({
			executionId,
			occurredAt: new Date(now).toISOString(),
			cursor: "cursor-" + index,
			adapterEventKey: randomUUID(),
			...(payload.kind
				? { type: "operation", schemaVersion: 2 }
				: { type: "completed", schemaVersion: 1 }),
			payload,
		})),
	});
	const lines = () =>
		log()
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line.split(" runtime ")[1]));
	return {
		read,
		page,
		requests,
		begin,
		observation,
		log,
		lines,
		intent,
		checkpoint,
	};
}

test("signed V4 read retains distinct operation attempts and unreported, empty, partial, zero and positive usage", async (t) => {
	const { read, page, requests, observation, log, lines } = replayFixture(t);
	const counts = [
		undefined,
		{},
		{ outputTokens: 0 },
		{ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
		{ inputTokens: 8, outputTokens: 4 },
	];
	const facts = counts.map((usage, i) => fact(i, usage));
	const response = page(...facts, { status: "completed" });
	assert.deepEqual(await read(() => response)(null), response);
	observation.checkProjection(facts.map((item) => sha(item.operationRef)));
	const observed = lines();
	assert.equal(observed[0].accepted, "running");
	assert.equal(observed.at(-1).terminal, "completed");
	assert.deepEqual(
		observed
			.slice(1, -1)
			.map((row) => [
				row.source,
				row.operationSha256,
				row.attemptSha256,
				row.usage,
			]),
		facts.map((item) => [
			"events",
			sha(item.operationRef),
			sha(item.attemptRef),
			item.usage ?? "unreported",
		]),
	);
	assert.doesNotMatch(
		log(),
		/private-|fixture-model|authorizationRecordId|runtime-execution-jws|fixture-ref/,
	);
	assert.deepEqual(requests, [null]);
});

test("a lost V4 response never replaces a verified prefix", async (t) => {
	const { begin, read, page, requests, observation, lines } = replayFixture(t);
	assert.throws(() => begin(acceptedTurn("other")), /BINDING_INVALID/);
	const first = fact(1, { cachedInputTokens: 0 });
	await read(() => page(first))(null);
	await assert.rejects(
		read(() => {
			throw new Error("lost");
		})("cursor-0"),
		/lost/,
	);
	assert.throws(
		() => observation.checkProjection([sha(first.operationRef)]),
		/BINDING_INVALID/,
	);
	assert.deepEqual(requests, [null, "cursor-0"]);
	assert.equal(lines().length, 2);
});

test("foreign replay is rejected before retaining any operation", async (t) => {
	const { read, page, lines } = replayFixture(t);
	await assert.rejects(
		read(() => ({ ...page(fact(1)), hostSessionRef: "other" }))(null),
		/REPLAY_INVALID/,
	);
	assert.equal(lines().length, 1);
});

for (const field of ["intent", "checkpoint", "authorization"]) {
	test(
		"no event query can be rebound through a changed " + field,
		async (t) => {
			const original = replayFixture(t);
			if (field !== "authorization") writeFileSync(original[field], "{}\n");
			await assert.rejects(
				original.read(
					() => assert.fail("unexpected read"),
					field === "authorization" ? "other" : undefined,
				)(null),
				/BINDING_INVALID/,
			);
			assert.deepEqual(original.requests, []);
			assert.equal(original.lines().length, 1);
		},
	);
}

test("a journal fact needs the same attempt and cannot be counted twice or fill in unreported use", async (t) => {
	const { read, page, observation, lines } = replayFixture(t);
	await read(() => page({ status: "completed" }))(null);
	const pending = fact(1, undefined, "started");
	observation.journal(pending);
	assert.throws(
		() => observation.journal({ ...fact(1), attemptRef: "other" }),
		/BINDING_INVALID/,
	);
	assert.throws(
		() =>
			observation.journal({
				...fact(1),
				model: { ...model, configVersion: "other" },
			}),
		/BINDING_INVALID/,
	);
	assert.throws(() => observation.checkProjection([]), /BINDING_INVALID/);
	observation.journal(fact(1));
	observation.checkProjection([sha(pending.operationRef)]);
	assert.throws(
		() => observation.checkProjection([sha("other")]),
		/BINDING_INVALID/,
	);
	assert.throws(() => observation.journal(fact(1)), /BINDING_INVALID/);
	assert.deepEqual(
		lines()
			.slice(2)
			.map((row) => [row.source, row.phase, row.usage]),
		[
			["journal", "started", "unreported"],
			["journal", "completed", "unreported"],
		],
	);
});

// These are the V2 event field limits, not a new restriction on the
// original configuration. The Driver never truncates a native model ID.
for (const [templateId, observed, limit] of [
	["codex", "test_model", 128],
	["claude", "test_model", 128],
	["opencode", "anthropic_test_model", 118],
	["pi", "configured_test_model", 117],
]) {
	test("ordinary V4 exact observed name for " + templateId, async (t) => {
		const { read, page, observation, lines } = replayFixture(
			t,
			templateId,
			"test_model",
		);
		const completion = fact(1, { outputTokens: 0 });
		const expected = { ...completion, model: { ...model, modelId: observed } };
		for (const mismatch of [
			{ modelId: "other_" + observed },
			{ modelId: observed + "_other" },
			{
				modelId:
					templateId === "opencode" || templateId === "pi"
						? "test_model"
						: "configured_test_model",
			},
			{ modelOptionId: "another" },
			{ configVersion: "v2" },
			{ reasoningLevel: "low" },
		])
			assert.throws(
				() =>
					observation.journal({
						...completion,
						model: { ...expected.model, ...mismatch },
					}),
				/TEMPLATE_PREFLIGHT_BINDING_INVALID/,
			);
		assert.equal(lines().length, 1);
		await read(() => page(expected, { status: "completed" }))(null);
		assert.equal(
			observation.checkProjection([sha(expected.operationRef)]).operations
				.length,
			1,
		);
		const at = initialTelemetryModelId({
			templateId,
			modelId: "m".repeat(limit),
		});
		assert.equal(at.length, 128);
		assert(
			RuntimeOperationFactV2Schema.safeParse({
				...expected,
				model: { ...expected.model, modelId: at },
			}).success,
		);
		assert(
			!RuntimeOperationFactV2Schema.safeParse({
				...expected,
				model: { ...expected.model, modelId: at + "m" },
			}).success,
		);
		assert.throws(
			() =>
				initialTelemetryModelId({ templateId, modelId: "m".repeat(limit + 1) }),
			/PREFLIGHT_NETWORK_DRIFT/,
		);
	});
}
