import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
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
import {
	initialEgressLog,
	initialHostIntent,
} from "../deploy/ack/template-model-egress.ts";
import {
	persistTemplateSubmitIntent,
	runInitialRuntimeReadback,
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
	// Synthetic writer inputs, held separately from both the Job and the
	// signed Host envelope. They cannot authorize sending a business request.
	const purpose = {
		approvalRef: randomUUID(),
		approvalSha256: hash("isolated-approval"),
		packageSha256: hash("isolated-inputs"),
		evidenceSha256: hash("isolated-evidence"),
	};
	const original = (value = input, held = purpose) =>
		initialHostIntent(
			value.runner,
			value.pod,
			intentSha256,
			value.networkPolicy,
			held,
		);
	return {
		input,
		intent,
		claims,
		original,
		intentSha256,
		purpose,
		signed,
		request,
	};
}

for (const transport of [undefined, "paseo-sdk-pod"]) {
	test(
		"p3 binds four rendered Host entries and original V4 intents " +
			(transport ?? "native"),
		async (t) => {
			t.mock.timers.enable({ apis: ["Date"], now: p3Deadline - 30_000 });
			const ids = new Set();
			for (const templateId of ["claude", "codex", "opencode", "pi"]) {
				const { input, intent, claims, original, intentSha256, purpose } =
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
				for (const [name, expected] of Object.entries(purpose)) {
					assert.equal(binding[name], expected);
					const incomplete = { ...purpose };
					delete incomplete[name];
					assert.throws(() => original(input, incomplete), drift);
				}
				assert.throws(
					() =>
						original(input, {
							...purpose,
							packageSha256: hash("other"),
						}),
					drift,
				);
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
		(job) => {
			job.namespace = "agent-infra-preview-p2";
		},
		(_job, current) => {
			current.spec.containers[0].env.find(
				(entry) => entry.name === "AGENT_INFRA_RUNTIME_AGENT_ID",
			).value = "other";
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

// Until #6074 lands the independent executor must fail closed. In a paired
// checkout run exactly these controls against the shared contract. Never
// replace its parser or its signature verification with a local schema.
const contract = new URL(
	"../packages/contracts/src/runtime/p3-preflight-v1.ts",
	import.meta.url,
);
const v1 = await import(contract.href).catch((error) => {
	if (error.code !== "ERR_MODULE_NOT_FOUND" || error.url !== contract.href)
		throw error;
	return undefined;
});

async function receipt(t) {
	const setup = await measurement(t, "codex", "paseo-sdk-pod");
	const {
		original,
		input,
		request,
		signed,
		claims,
		purpose,
		intent,
		intentSha256,
	} = setup;
	const { runner, pod, networkPolicy } = input;
	const { executionId } = intent.frozen;
	const hostNonce = randomUUID();
	const response = {
		schemaVersion: 4,
		hostSessionRef: randomUUID(),
		operationId: executionId,
		result: { outcome: "accepted", status: "running" },
	};
	const exchange = { response, intentSha256, hostNonce };
	const attempt = {
		kind: "model",
		phase: "intent",
		operationRef: randomUUID(),
		attemptRef: randomUUID(),
		model: {
			configVersion: runner.runtimeConfigVersion,
			modelId: runner.modelId,
			modelOptionId: runner.modelOptionId,
			reasoningLevel: runner.reasoningLevel,
		},
	};
	const at = intent.submittedAt;
	const target = {
		templateId: runner.templateId,
		origin: runner.approvedRelayOrigin,
		trustSha256: hash("trust"),
		answers: [],
		peers: [],
	};
	for (const {
		destination: { ip },
	} of runner.modelEgress) {
		target.answers.push({
			resolver: "127.0.0.1",
			name: "relay.p3.test",
			family: ip.includes(":") ? "AAAA" : "A",
			kind: "address",
			value: ip,
			startedAt: at,
			ttlSeconds: 60,
		});
		target.peers.push({
			address: ip,
			leafSha256: hash(ip),
			verifiedAt: at,
			expiresAt: at + 60_000,
		});
	}
	const pack = (delta = {}) => {
		const handoff = {
			v: 1,
			purpose: "p3-5810-submit",
			binding: { ...original().binding, hostNonce, ...delta },
			baseline: target,
			observed: target,
		};
		return {
			...handoff,
			signature: sign(
				null,
				v1.p3PreflightHandoffSigningBytesV1(handoff),
				batch.privateKey,
			).toString("base64url"),
			submit: {
				businessRequest: { ...request, grant: signed },
				privateKeyField: {
					schemaVersion: 1,
					context: {
						...intent.frozen,
						grantId: claims.grantId,
						requestDigest: claims.requestDigest,
					},
					keyDelivery: { relayKey: randomUUID() },
				},
			},
		};
	};
	const service = randomUUID();
	let post;
	const server = createServer(async (request, response) => {
		assert.equal(request.method, "POST");
		assert.equal(request.headers.authorization, "Bearer " + service);
		let body = "";
		for await (const chunk of request) body += chunk;
		const result = await post(request.url, JSON.parse(body));
		if (result === undefined) return response.destroy();
		response.setHeader("content-type", "application/json");
		response.end(result);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => server.close());
	runner.runtimeBaseUrl = "http://127.0.0.1:" + server.address().port + "/";
	const run = (receive, held, consume = assert.fail, publish = assert.fail) => {
		post = receive;
		return runInitialRuntimeReadback(
			{
				job: runner,
				requestDigest: claims.requestDigest,
				writer: { publicKey: batch.publicKey, purpose },
				instance: () => ({ pod, policy: networkPolicy }),
				serviceToken: service,
				exchange: held,
			},
			consume,
			publish,
		);
	};
	const log = (digest) =>
		initialEgressLog(
			runner,
			runner.initialRelay,
			runner.outputDirectory,
			digest,
		);
	return {
		runner,
		attempt,
		exchange,
		purpose,
		executionId,
		target,
		at,
		run,
		pack,
		log,
	};
}

test("the initial runner rejects an uncorroborated checkpoint before selecting a Host session", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: p3Deadline - 30_000 });
	const { runner, exchange, run, log } = await receipt(t);
	const {
		frozen,
		authorizationRecordId,
		submittedAt,
		sourceCommit,
		imageDigest,
	} = JSON.parse(
		await readFile(join(runner.outputDirectory, "submit-intent.json"), "utf8"),
	);
	const checkpoint = {
		sourceCommit,
		imageDigest,
		frozen,
		authorizationRecordId,
		submittedAt,
		accepted: exchange.response,
		intentSha256: exchange.intentSha256,
	};
	const file = join(runner.outputDirectory, "in-flight.json");
	let reads = 0;
	for (const delta of [
		{},
		{ hostSessionRef: "other" },
		{ operationId: "other" },
	]) {
		await writeFile(
			file,
			JSON.stringify({
				...checkpoint,
				accepted: { ...checkpoint.accepted, ...delta },
			}) + "\n",
			{ mode: 0o600 },
		);
		await assert.rejects(
			run(async () => ++reads),
			drift,
		);
		assert.equal(log(), "initial-model-egress unavailable\n");
	}
	assert.equal(reads, 0);
});

if (!v1) {
	test("the initial runner cannot read Host records without the reviewed V1 contract", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: p3Deadline - 30_000 });
		const { exchange, run, log } = await receipt(t);
		await assert.rejects(
			run(assert.fail, exchange),
			/PREFLIGHT_RUNTIME_PROTOCOL_UNSUPPORTED/,
		);
		assert.equal(log(), "initial-model-egress unavailable\n");
	});
} else {
	test("the initial runner rejects signed substitutions and missing independent material before any read", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: p3Deadline - 30_000 });
		let reads = 0;
		for (const name of [
			"approvalRef",
			"approvalSha256",
			"packageSha256",
			"evidenceSha256",
		]) {
			for (const missing of [false, true]) {
				const { run, pack, exchange, purpose } = await receipt(t);
				const handoff = pack(
					missing
						? {}
						: { [name]: name === "approvalRef" ? randomUUID() : hash("other") },
				);
				if (missing) delete purpose[name];
				await assert.rejects(
					run(async () => ++reads, { ...exchange, handoff }),
					drift,
				);
			}
		}
		assert.equal(reads, 0);
	});

	test("initial runner cannot infer a model attempt from the Host or a different protocol", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: p3Deadline - 30_000 });
		for (const mode of ["wrong-version", "missing-attempt"]) {
			const { run, pack, exchange, log } = await receipt(t);
			const handoff = pack();
			if (mode === "wrong-version") handoff.v = 2;
			let consumed = false;
			await assert.rejects(
				run(assert.fail, { ...exchange, handoff }, async () => {
					consumed = true;
				}),
			);
			assert.equal(consumed, mode === "missing-attempt");
			assert.equal(log(), "initial-model-egress unavailable\n");
		}
	});

	for (const mode of [
		"completed",
		"rejected",
		"lost-final-nonce",
		"wrong-final-nonce",
		"wrong-row",
		"late-flush",
		"interrupted",
		"restarted",
		"checkpoint-changed",
	]) {
		test(
			"initial runner reconciles the accepted attempt before cleanup: " + mode,
			async (t) => {
				t.mock.timers.enable({ apis: ["Date"], now: p3Deadline - 30_000 });
				const {
					attempt,
					executionId,
					exchange,
					pack,
					log,
					run,
					target,
					at,
					runner,
				} = await receipt(t);
				const handoff = pack();
				const handoffSha256 = v1.p3PreflightHandoffSha256V1(handoff);
				const { operationRef, attemptRef } = attempt;
				const request = {
					v: 1,
					purpose: "p3-5810-check",
					handoffSha256,
					operationRef,
					attemptRef,
					socketRef: randomUUID(),
					writeSeq: 1,
					nonce: randomUUID(),
					deadline: at + 1000,
				};
				const ref = {
					socketRef: request.socketRef,
					writeSeq: 1,
					checkSha256: v1.p3PreflightCheckSha256V1(request),
				};
				const records = [];
				const append = (row) =>
					records.push({
						v: 1,
						handoffSha256,
						operationRef,
						attemptRef,
						at,
						seq: records.length + 1,
						...row,
					});
				append({ stage: "dns", answers: target.answers, failure: null });
				append({ stage: "check", ...ref });
				if (mode === "rejected")
					append({
						stage: "rejected",
						check: ref,
						authorizationBytes: 0,
						bodyBytes: 0,
						code: "denied",
					});
				else
					append({
						stage: "handed-off",
						...ref,
						bytes: 244,
						authorizationBytes: 53,
						bodyBytes: 60,
					});
				if (mode === "completed") {
					append({ stage: "flushed", ...ref, acceptedBytes: 244 });
					append({
						stage: "terminal",
						status: 200,
						code: null,
						outcome: "completed",
					});
				}
				if (mode === "wrong-row") records[2].attemptRef = randomUUID();
				let reads = 0;
				let checks = 0;
				const post = async (path, body) => {
					if (path === "/internal/runtime/p3-preflight/v1/nonce") {
						assert.deepEqual(body, {});
						if (reads && mode === "lost-final-nonce") return undefined;
						const changed =
							reads &&
							(mode === "wrong-final-nonce" ||
								(mode === "restarted" && reads > 1));
						return JSON.stringify({
							v: 1,
							hostNonce: changed ? randomUUID() : exchange.hostNonce,
						});
					}
					assert.deepEqual(body, { v: 1, handoffSha256 });
					if (path === "/internal/runtime/p3-preflight/v1/checks/next") {
						assert.equal(++checks, 1);
						return JSON.stringify({ v: 1, request });
					}
					assert.equal(path, "/internal/runtime/p3-preflight/v1/records");
					reads++;
					if (mode === "restarted" && reads > 1) return '{"v":1,"records":[]}';
					return JSON.stringify({ v: 1, records });
				};
				let digest;
				const operation = run(
					post,
					{ ...exchange, handoff },
					async (runtime) => {
						assert.equal(
							runtime.accepted.hostSessionRef,
							exchange.response.hostSessionRef,
						);
						await assert.rejects(runtime.observe("other", attempt), drift);
						const check = await runtime.observe(executionId, attempt);
						assert.equal(check.checkSha256, ref.checkSha256);
						await runtime.observe(executionId, {
							...attempt,
							phase: "started",
						});
						if (mode === "late-flush" || mode === "restarted") {
							append({
								stage: "terminal",
								status: null,
								code: "unknown",
								outcome: "unknown",
							});
							const first = await runtime.read();
							assert.equal(first.effects[0].handedOffBytes, 244);
							assert.equal(first.effects[0].outcome, "unknown");
							assert.equal(first.effects[0].flushedBytes, undefined);
						}
						if (mode === "late-flush") {
							append({ stage: "flushed", ...ref, acceptedBytes: 244 });
							assert.deepEqual(
								(await runtime.read()).effects[0],
								lateInitialFlush(
									attempt,
									at,
									{ ...ref, deadline: request.deadline },
									records,
								),
							);
						}
						if (mode === "interrupted")
							throw new Error("isolated replay stopped");
						if (mode === "checkpoint-changed") {
							const file = join(runner.outputDirectory, "in-flight.json");
							const checkpoint = JSON.parse(await readFile(file, "utf8"));
							checkpoint.accepted.hostSessionRef = "other";
							await writeFile(file, JSON.stringify(checkpoint) + "\n");
						}
					},
					async (result) => {
						assert.equal(digest, undefined);
						assert.equal(result.measureId, runner.initialMeasurement.measureId);
						digest = result.readbackSha256;
					},
				);
				if (mode === "interrupted")
					await assert.rejects(operation, /isolated replay stopped/);
				else await operation;
				if (mode === "checkpoint-changed") {
					assert.equal(reads, 0);
					assert.equal(log(digest), "initial-model-egress unavailable\n");
					return;
				}
				assert.equal(log(), "initial-model-egress unavailable\n");
				assert.equal(log(hash("other")), "initial-model-egress unavailable\n");
				const line = log(digest);
				assert(
					![
						operationRef,
						attemptRef,
						exchange.hostNonce,
						request.socketRef,
						request.nonce,
						target.origin,
						exchange.response.hostSessionRef,
						handoff.submit.privateKeyField.keyDelivery.relayKey,
					].some((value) => line.includes(value)),
				);
				const result = JSON.parse(line.slice("initial-model-egress ".length));
				assert.equal(result.modelConnection, "unproven");
				assert.equal(
					result.recordsAvailable,
					["completed", "rejected", "interrupted", "late-flush"].includes(mode),
				);
				const [effect] = result.effects;
				assert.equal(
					effect.outcome,
					["completed", "rejected"].includes(mode) ? mode : "unknown",
				);
				assert.equal(effect.operationSha256, hash(operationRef));
				assert.equal(effect.attemptSha256, hash(attemptRef));
				assert.equal(
					effect.handedOffBytes,
					["wrong-row", "wrong-final-nonce"].includes(mode)
						? undefined
						: mode === "rejected"
							? 0
							: 244,
				);
				assert.equal(
					effect.flushedBytes,
					["late-flush", "completed"].includes(mode)
						? 244
						: mode === "rejected"
							? 0
							: undefined,
				);
				assert.equal(checks, 1);
				assert.equal(
					reads,
					mode === "late-flush" ? 3 : mode === "restarted" ? 2 : 1,
				);
				await assert.rejects(run(post), drift);
				assert.equal(checks, 1);
			},
		);
	}
}
