import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWorkerRuntimeGrantSignerV4 } from "../apps/platform-worker/src/runtime-grant-signer-v4.ts";
import { initialAttemptEffect } from "../deploy/ack/preview-initial-journal.ts";
import {
	checkInitialGrant,
	checkInitialHostLaunch,
	initialHostLaunch,
} from "../deploy/ack/preview-initial-measurement.ts";
import {
	p3Application,
	p3Deadline,
} from "../deploy/ack/preview-p3-sequence.ts";
import { initialHostIntent } from "../deploy/ack/template-model-egress.ts";
import {
	persistTemplateSubmitIntent,
	templatePreflightRequest,
	templatePreflightTurn,
} from "../deploy/ack/template-model-preflight-runner.mts";
import { runtimeRequestDigestV4 } from "../packages/contracts/src/runtime/index.ts";
import {
	initialHostFixture,
	lateInitialFlush,
} from "./support/p3-initial-host.mjs";

const hash = (data) => createHash("sha256").update(data).digest("hex");
const drift = /PREFLIGHT_NETWORK_DRIFT/;
const batch = generateKeyPairSync("ed25519");
const signer = createWorkerRuntimeGrantSignerV4({
	...batch,
	issuer: "ack-template-validation",
	workerId: "ack-template-validator",
	keyId: "ack-validation-v1",
});

async function measurement(t, templateId, transport) {
	const directory = await mkdtemp(join(tmpdir(), "p3-host-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const input = initialHostFixture({
		templateId,
		transport,
		sourceCommit: "a".repeat(40),
		executorSha: "b".repeat(40),
		publicKey: batch.publicKey,
		origin: "https://relay.p3.test",
		pendingAt: Date.now() - 10,
		deadline: p3Deadline,
		outputDirectory: directory,
	});
	const { runner: job, binding } = input;
	const frozen = templatePreflightTurn(
		job.agentId,
		"template-validation-" + randomUUID(),
		binding?.conversationId ?? (transport ? job.containerName : undefined),
	);
	const request = templatePreflightRequest(frozen, job);
	const authorizationRecordId = "isolated-validation-" + randomUUID();
	const signed = signer.sign(request, authorizationRecordId);
	const claims = signer.verify(signed);
	assert.equal(claims.requestDigest, await runtimeRequestDigestV4(request));
	const intent = {
		sourceCommit: job.sourceCommit,
		imageDigest: job.imageDigest,
		frozen,
		authorizationRecordId,
		submittedAt: Date.now(),
	};
	const intentSha256 = await persistTemplateSubmitIntent(
		job,
		intent,
		job.initialPodUid,
		claims,
	);
	const original = (value = input) =>
		initialHostIntent(
			value.runner,
			value.pod,
			intentSha256,
			value.networkPolicy,
		);
	return { input, intent, claims, original, intentSha256 };
}

for (const transport of [undefined, "paseo-sdk-pod"]) {
	test(
		"p3 binds four rendered Host entries and original V4 intents " +
			(transport ?? "native"),
		async (t) => {
			t.mock.timers.enable({ apis: ["Date"], now: p3Deadline - 30_000 });
			const ids = new Set();
			for (const templateId of ["claude", "codex", "opencode", "pi"]) {
				const { input, intent, claims, original, intentSha256 } =
					await measurement(t, templateId, transport);
				const { pod, runner, networkPolicy } = input;
				const { binding, scope } = original();
				ids.add(binding.measureId);
				assert.deepEqual(pod.spec.containers[0].args, [
					"--p3-preflight-v1",
					"6000001",
					"1",
					templateId,
					binding.measureId,
				]);
				assert.equal(binding.runAttempt, 1);
				assert.equal(binding.policyUid, networkPolicy.metadata.uid);
				assert.equal(binding.containerId, runner.initialContainerId);
				assert.equal(binding.template.transport, transport ?? null);
				assert.equal(binding.template.protocol, runner.protocol);
				assert.equal(binding.requestDigest, claims.requestDigest);
				assert.equal(binding.executionId, intent.frozen.executionId);
				assert.equal(binding.grantId, claims.grantId);
				assert.equal(
					binding.authorizationRecordId,
					intent.authorizationRecordId,
				);
				assert.equal(scope.intentSha256, intentSha256);
				assert.equal(
					scope.installationSha256,
					runner.initialRelay.installationSha256,
				);
				assert(
					!/relayKey|token|hostNonce|socketRef|operationRef|approved|attemptRef/.test(
						JSON.stringify(original()),
					),
				);
				assert.throws(
					() => checkInitialGrant(runner.initialMeasurement, pod),
					drift,
				);
				const directory = runner.outputDirectory;
				await assert.rejects(
					persistTemplateSubmitIntent(
						runner,
						{
							...intent,
							authorizationRecordId: "other",
						},
						runner.initialPodUid,
						claims,
					),
					{ code: "EEXIST" },
				);
				assert.equal(
					hash(await readFile(join(directory, "submit-intent.json"))),
					intentSha256,
				);
			}
			assert.equal(ids.size, 4);
		},
	);
}

test("p3 never resumes another attempt, Pod, policy or Host and cannot opt in the fixed App", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: p3Deadline - 30_000 });
	const { input, original } = await measurement(t, "codex", "paseo-sdk-pod");
	const { runner, pod } = input;
	for (const change of [
		(job) => {
			job.initialRelay.runId = "6000002";
		},
		(job) => {
			job.initialRelay.attempt = "2";
		},
		(job) => {
			job.initialRelay.pendingAt = Date.now() + 1;
		},
		(job) => {
			job.initialRelay.deadline += 1;
		},
		(job) => {
			job.initialMeasurement.measureId = randomUUID();
		},
		(job) => {
			job.initialMeasurement.grantPublicKeySha256 = hash("foreign");
		},
		(job) => {
			job.initialContainerId = "replacement";
		},
		(job) => {
			job.validationContext.installationId = "other";
		},
		(job) => {
			job.approvedRelayOrigin = "https://different.test";
		},
		(job) => {
			job.modelEgress.pop();
		},
		(job) => {
			job.dnsEgress[0].ip = "127.0.0.2";
		},
		(job) => {
			job.sourceCommit = p3Application;
		},
		(_job, current) => {
			current.status.containerStatuses[0].restartCount++;
		},
		(_job, current) => {
			current.metadata.uid = randomUUID();
		},
		(_job, current) => {
			current.spec.dnsPolicy = "Default";
		},
		(_job, current) => {
			current.spec.containers[0].command = ["other"];
		},
		(_job, current) => {
			current.spec.containers[0].args.pop();
		},
		(_job, current) => {
			current.spec.containers[0].args[0] = "--p3-preflight-v2";
		},
		(_job, current) => {
			current.spec.containers[0].image += "-changed";
		},
		(_job, _current, policy) => {
			policy.metadata.uid = randomUUID();
		},
		(_job, _current, policy) => {
			policy.spec.egress.pop();
		},
	]) {
		const changed = structuredClone(input);
		change(changed.runner, changed.pod, changed.networkPolicy);
		assert.throws(() => original(changed), drift);
	}
	assert.throws(
		() => initialHostLaunch({ ...runner, sourceCommit: p3Application }),
		drift,
	);
	assert.throws(
		() => checkInitialHostLaunch({ ...runner, transport: undefined }, pod),
		drift,
	);
	const initial = original();
	t.mock.timers.tick(30_000);
	assert.throws(() => initialHostLaunch(runner), drift);
	assert.deepEqual(original(), initial);
});

// Unit controls for already parsed V1 records. These counts describe what a
// callback reported, not a partially interruptible socket or peer receipt.
test("one p3 write keeps an unknown result even when the callback arrives later", () => {
	const attempt = { operationRef: randomUUID(), attemptRef: randomUUID() };
	const ref = {
		socketRef: randomUUID(),
		writeSeq: 1,
		checkSha256: hash("check"),
	};
	const expected = { ...attempt, ...ref, deadline: 1900 };
	const dns = {
		stage: "dns",
		at: 1100,
		failure: null,
		answers: [{ startedAt: 1000, ttlSeconds: 1 }],
	};
	const check = { stage: "check", at: 1150, ...ref };
	const sent = {
		stage: "handed-off",
		...ref,
		bytes: 244,
		authorizationBytes: 53,
		bodyBytes: 60,
	};
	const flushed = { stage: "flushed", ...ref, acceptedBytes: 244 };
	const unknown = { stage: "terminal", outcome: "unknown", status: null };
	const done = { stage: "terminal", outcome: "completed", status: 200 };
	const reject = {
		stage: "rejected",
		check: ref,
		authorizationBytes: 0,
		bodyBytes: 0,
	};
	const observe = (...rows) =>
		initialAttemptEffect(attempt, 990, expected, rows);
	assert.equal(observe().outcome, "unknown");
	assert.equal(observe().handedOffBytes, undefined);
	assert.equal(observe(dns, check, reject).handedOffBytes, 0);
	assert.equal(observe(dns, check, sent).flushedBytes, undefined);
	assert.equal(observe(dns, check, sent, done).outcome, "unknown");
	const late = lateInitialFlush(attempt, 990, expected, [
		dns,
		check,
		sent,
		flushed,
		unknown,
	]);
	assert.equal(late.flushedBytes, 244);
	const partial = observe(
		dns,
		check,
		sent,
		{ ...flushed, acceptedBytes: 37 },
		done,
	);
	assert.equal(partial.outcome, "unknown");
	assert.equal(partial.flushedBytes, 37);
	assert.equal(observe(dns, check, sent, flushed, done).outcome, "completed");
	assert(!JSON.stringify(late).includes(ref.socketRef));
	for (const rows of [
		[dns, check, sent, reject],
		[dns, check, sent, sent],
		[dns, check, sent, flushed, unknown, done],
		[dns, check, { ...sent, socketRef: "other" }],
		[dns, check, sent, { ...flushed, acceptedBytes: 245 }],
		[dns, check, sent, { ...flushed, writeSeq: 2 }],
		[dns, { ...check, checkSha256: hash("other") }, sent],
		[{ ...dns, answers: [{ startedAt: 1000, ttlSeconds: 0 }] }, check],
		[{ ...dns, failure: { code: "incomplete" } }, check],
	])
		assert.throws(() => observe(...rows), drift);
});
