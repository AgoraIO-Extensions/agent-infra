// Negative controls only. Count both process starts and the two IPC receivers
// independently. Local files cannot produce an authorised measurement or archive.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, createPublicKey, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	appendFileSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const [file, role] = process.argv.slice(2);
const bytes = readFileSync(file);
const { initialRelay, ...job } = JSON.parse(bytes);
const {
	templateId,
	sourceCommit,
	imageDigest,
	configurationRevision,
	namespace,
	transport,
	outputDirectory,
} = job;
const { now, fault } = JSON.parse(readFileSync("scenario.json"));
Date.now = () => now;
const stage = job.paseoStdioCandidate
	? "stdio"
	: initialRelay?.pendingAt !== undefined
		? "install"
		: templateId === "claude" && transport
			? "sdk"
			: "ordinary";
const {
	GITHUB_RUN_ID: run,
	GITHUB_RUN_ATTEMPT: attempt,
	AGENT_INFRA_P3_INITIAL_WRITE_UNTIL: until,
} = process.env;
const note = (phase, id) =>
	appendFileSync(
		"trace",
		JSON.stringify({ templateId, stage, phase, id, run, attempt }) + "\n",
	);
const save = (name, value) =>
	writeFileSync(join(outputDirectory, name), JSON.stringify(value) + "\n", {
		mode: 0o600,
		flag: "wx",
		flush: true,
	});
if (role === "--preview-diagnostics") {
	note("outer");
	let measurement;
	if (initialRelay) {
		assert.equal(
			until,
			stage === "install" ? String(initialRelay.deadline) : undefined,
		);
		const response = once(process, "message");
		process.send(hash(bytes));
		[measurement] = await response;
		const key = createPublicKey(readFileSync(job.grantPrivateKeyFile)).export({
			format: "pem",
			type: "spki",
		});
		assert.equal(measurement.grantPublicKeySha256, hash(key));
	}
	const worker = fork(import.meta.filename, [file, "inner"]);
	worker.on("message", ({ phase, id }) => {
		note(phase, id);
		if (
			phase === "model" &&
			fault?.kind === "lost" &&
			fault.template === templateId &&
			fault.stage === stage
		) {
			worker.kill();
			return;
		}
		worker.send(id);
	});
	worker.send({ measurement });
	const [status] = await once(worker, "exit");
	if (initialRelay) process.disconnect();
	process.exitCode = status ?? 1;
} else {
	assert.equal(role, "inner");
	const [{ measurement }] = await once(process, "message");
	const executionId =
		"template-validation-" + (measurement?.measureId ?? randomUUID());
	note("inner", executionId);
	const owner = randomUUID();
	const name = "ack-preflight-" + templateId + "-" + owner.slice(0, 8);
	const agentId =
		"template-validation-agent-" + templateId + "-" + owner.slice(0, 8);
	const frozen = {
		executionId,
		agentId,
		executionSource: "eval",
		channelId: "isolated-template-validation",
		requestId: randomUUID(),
		traceId: randomUUID(),
		turnId: randomUUID(),
		conversationId: name,
		sessionGeneration: 1,
		hostSessionRef: null,
		principal: { kind: "application", id: randomUUID() },
		operation: {
			kind: "execution",
			id: executionId,
			deliveryFence: 1,
			executionDeliveryFence: 1,
		},
		keyBinding: {
			purpose: "agent-default",
			subjectId: agentId,
			ciphertextRef: randomUUID(),
			version: 1,
		},
	};
	const original = {
		sourceCommit,
		imageDigest,
		frozen,
		authorizationRecordId: randomUUID(),
		submittedAt: now,
	};
	const podUid = randomUUID();
	const policyUid = randomUUID();
	const container = randomUUID();
	const network = {
		networkPolicyUidSha256: hash(policyUid),
		networkPolicySpecSha256: hash("test-policy"),
	};
	mkdirSync(outputDirectory, { mode: 0o700 });
	save("submit-intent.json", {
		...original,
		configurationRevision,
		namespace,
		podUid,
		grantId: randomUUID(),
		requestDigest: hash(executionId),
		...(initialRelay && {
			initialMeasurement: measurement,
			templateId,
			initialRelay,
			containerSha256: hash(container),
			...network,
		}),
	});
	note("intent", executionId);
	if (stage === "install" && fault?.kind === "local-results") {
		// Synthetic child files only. No Host or model request is made.
		const { templatePreflightValidationReceipt } = await import(
			"../../deploy/ack/template-validation.mjs"
		);
		const { paseoTemplateEvidence } = await import(
			"../../deploy/ack/paseo-template.mjs"
		);
		const { readInitialRunnerResult } = await import(
			"../../deploy/ack/template-model-egress.ts"
		);
		const { piContainerResources, workloadResourceConfigurationHashV1 } =
			await import(
				"../../packages/platform-core/src/workload-resource-configuration.ts"
			);
		const { change } = fault;
		const hostSessionRef = "fixture-session";
		const accepted = {
			schemaVersion: 4,
			hostSessionRef,
			operationId: executionId,
			result: { outcome: "accepted", status: "running" },
		};
		const runnerJob = {
			...job,
			initialRelay,
			initialMeasurement: measurement,
			initialPodUid: podUid,
			initialContainerId: container,
			agentId,
			...network,
		};
		save("in-flight.json", { ...original, accepted });
		const tuple = {
			schemaVersion: 1,
			sourceCommit,
			imageDigest,
			configurationRevision,
			executionId,
			templateId,
			modelId: job.modelId,
			validatedAt: now,
		};
		const observedModel =
			({ opencode: "anthropic_", pi: "configured_" }[templateId] ?? "") +
			job.modelId;
		const raw = {
			...tuple,
			scope: job.scope,
			runtimeConfigVersion: job.runtimeConfigVersion,
			transport,
			transportEvidence: paseoTemplateEvidence(templateId, transport),
			terminalStatus: "completed",
			replyMatched: true,
			replySha256: hash(change === "reply" ? "other" : "READY"),
			modelFactSource: "protected-driver-journal",
			nativeTelemetryModelIds: [observedModel],
			modelOperationCount: 1,
			modelOperationRefs: [hash("fixture-operation")],
			submittedAt: now,
			hostSessionRefSha256: hash(
				change === "session" ? "other" : hostSessionRef,
			),
			operatorApprovalRef: job.operatorApprovalRef,
			resumedExistingExecution: false,
		};
		if (change === "intact" || change === "cleanup") {
			const { observeInitialTurn } = await import(
				"../../deploy/ack/preview-initial-measurement.ts"
			);
			const contracts = await import(
				"../../packages/contracts/src/runtime/index.ts"
			);
			const model = {
				modelOptionId: job.modelOptionId,
				modelId: observedModel,
				configVersion: job.runtimeConfigVersion,
				reasoningLevel: job.reasoningLevel,
			};
			const operation = observeInitialTurn(
				runnerJob,
				hash(readFileSync(join(outputDirectory, "submit-intent.json"))),
				JSON.stringify(model),
				original,
				contracts.RuntimeOperationResponseV4Schema.parse(accepted),
			);
			operation.checkRead(
				frozen,
				hostSessionRef,
				original.authorizationRecordId,
			);
			operation.replay(
				contracts.RuntimeEventReplayResponseV4Schema.parse({
					schemaVersion: 4,
					hostSessionRef,
					executionId,
					events: [
						{
							schemaVersion: 1,
							type: "completed",
							executionId,
							occurredAt: new Date(now).toISOString(),
							cursor: "end",
							adapterEventKey: "end",
							payload: { status: "completed" },
						},
					],
				}),
			);
			operation.journal(
				contracts.RuntimeOperationFactV2Schema.parse({
					kind: "model",
					operationRef: "fixture-operation",
					attemptRef: "fixture-attempt",
					phase: "completed",
					model,
					usage: { outputTokens: 0 },
				}),
			);
			operation.checkProjection(raw.modelOperationRefs);
		}
		save("template-model-preflight.receipt.json", raw);
		await readInitialRunnerResult(runnerJob).then(
			() => note("local-tuple", executionId),
			() => note("invalid-tuple", executionId),
		);
		if (change === "pair") tuple.executionId = randomUUID();
		save("template-validation-codex.candidate.json", {
			...tuple,
			driver: job.driver,
			status: "passed",
			evidenceKind: "real-runtime-model",
			validUntil: now + 3_600_000,
		});
		save(
			"template-model-validation.receipt.json",
			templatePreflightValidationReceipt({
				...raw,
				executionId: tuple.executionId,
				validationTarget: job.validationContext,
			}),
		);
		if (change !== "missing")
			save("runtime-capacity.receipt.json", {
				scope: "ack-runtime-capacity",
				sourceCommit,
				imageDigest,
				transport,
				submittedAt: now,
				completedAt: now,
				terminalStatus: "completed",
				replyMatched: true,
				modelOperationCount: 1,
				resourceConfigurationHash: workloadResourceConfigurationHashV1(job),
				storageSize: job.storageSize,
				storageClassName: change === "storage" ? "other" : job.storageClassName,
				observedResources: job.resources,
				observedContainerResources: [
					{
						name: "runtime",
						resources: piContainerResources(job.resources, "host"),
					},
					{
						name: "pi-paseo",
						resources: piContainerResources(job.resources, "pi"),
					},
				],
			});
		save("owned-resource-identities.json", {
			schemaVersion: 1,
			kind: "ack-template-owned-resources",
			templateId,
			sourceCommit,
			namespace,
			imageDigest,
			owner,
			resources: [
				"Secret",
				"ServiceAccount",
				"NetworkPolicy",
				"PersistentVolumeClaim",
				"Pod",
			].map((kind) => ({
				kind,
				name,
				uid:
					kind === "Pod"
						? podUid
						: kind === "NetworkPolicy"
							? policyUid
							: randomUUID(),
				state:
					change === "cleanup"
						? kind === "Pod"
							? "cleanup-unverified"
							: "created"
						: "deleted",
			})),
		});
	}
	// A regression to an ordinary retry reaches the armed receiver. Both
	// sides count the original ID before any response can be lost.
	if (stage === "ordinary") {
		for (const phase of ["host", "model"]) {
			const answer = once(process, "message");
			process.send({ phase, id: executionId });
			assert.equal((await answer)[0], executionId);
		}
		note("terminal", executionId);
		note("cleanup", executionId);
	}
	process.disconnect();
	// Even a zero exit with an intent cannot prove authority or acceptance.
	process.exitCode =
		fault?.kind === "empty-exit" ||
		(fault?.kind === "local-results" && fault.change !== "cleanup")
			? 0
			: 1;
}
