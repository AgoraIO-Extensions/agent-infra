// Synthetic child boundary for preview-p3-preflight.test.mjs only. The test
// workspace points here instead of a cluster. No authority or network client.
// Launches, durable intent and receipts at the IPC receiver are counted apart.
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
import { pathToFileURL } from "node:url";
import { paseoTemplateEvidence } from "../../deploy/ack/paseo-template.mjs";
import {
	protectedEvidenceFiles,
	templatePreflightExpectedReply,
} from "../../deploy/ack/production-template-measurement.ts";
import { projectTemplateCapacity } from "../../deploy/ack/template-preflight-capacity.ts";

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
	driver,
	modelId,
	transport,
	outputDirectory,
} = job;
const { now, fault } = JSON.parse(readFileSync("scenario.json"));
Date.now = () => now;
const stage = job.paseoStdioCandidate
	? "stdio"
	: initialRelay
		? "install"
		: "sdk";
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
		assert.equal(until, String(initialRelay.deadline));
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
		worker.send(id);
	});
	worker.send({ measurement });
	const [status] = await once(worker, "exit");
	if (initialRelay) process.disconnect();
	process.exitCode = status ?? 1;
} else {
	assert.equal(role, "inner");
	const [{ measurement }] = await once(process, "message");
	const executionId = "template-validation-" + randomUUID();
	note("inner", executionId);
	const load = (path) =>
		import(pathToFileURL(join(job.worktree, "deploy/ack", path)));
	const { renderTemplatePreflightPod } = await load(
		"template-model-preflight.mjs",
	);
	const { templatePreflightValidationReceipt } = await load(
		"template-validation.mjs",
	);
	const owner = randomUUID();
	const publicKey = createPublicKey(
		readFileSync(job.grantPrivateKeyFile),
	).export({ format: "pem", type: "spki" });
	const { pod, networkPolicy } = renderTemplatePreflightPod({
		job,
		owner,
		publicKey,
		modelConfig: "{}",
		serviceToken: "synthetic",
	});
	const name = pod.metadata.name;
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
	const network = {
		networkPolicyUidSha256: hash(policyUid),
		networkPolicySpecSha256: hash(JSON.stringify(networkPolicy.spec)),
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
			containerSha256: hash(randomUUID()),
			...network,
		}),
	});
	note("intent", executionId);
	for (const phase of ["host", "model"]) {
		const answer = once(process, "message");
		process.send({ phase, id: executionId });
		assert.equal((await answer)[0], executionId);
	}
	process.disconnect();
	const hostSessionRef = randomUUID();
	const failed =
		fault?.template === templateId && fault.stage === stage
			? fault.kind
			: undefined;
	const accepted = {
		schemaVersion: 4,
		hostSessionRef,
		operationId: failed === "wrong-operation" ? "another" : executionId,
		result: { outcome: "accepted", status: "running" },
	};
	if (failed === "lost") process.exitCode = 1;
	else {
		save("in-flight.json", { ...original, accepted });
		const files = protectedEvidenceFiles(templateId);
		const tuple = {
			schemaVersion: 1,
			templateId,
			sourceCommit,
			imageDigest,
			configurationRevision,
			modelId,
			executionId,
			validatedAt: now,
		};
		const terminal = {
			modelOperationCount: 1,
			terminalStatus: "completed",
			replyMatched: true,
			submittedAt: now,
		};
		const model = {
			...tuple,
			...terminal,
			scope: job.scope,
			resumedExistingExecution: false,
			operatorApprovalRef: job.operatorApprovalRef,
			hostSessionRefSha256: hash(hostSessionRef),
			runtimeConfigVersion: job.runtimeConfigVersion,
			approvedRelayOriginSha256: hash(job.approvedRelayOrigin),
			modelFactSource: "protected-driver-journal",
			replySha256: hash(templatePreflightExpectedReply),
			modelOperationRefs: [hash(executionId)],
			...(transport && {
				transport,
				transportEvidence: paseoTemplateEvidence(templateId, transport),
			}),
			...(job.paseoStdioCandidate && {
				provider: templateId,
				driver,
				paseoVersion: "0.17.4",
				sessionLayout: "session-sandbox",
				stdioRelaySha256: hash("relay"),
			}),
		};
		save(files.model, model);
		save(files.candidate, {
			...tuple,
			driver,
			status: "passed",
			evidenceKind: "real-runtime-model",
			validUntil: now + 3600000,
		});
		save(
			files.validation,
			templatePreflightValidationReceipt({
				...model,
				validationTarget: job.validationContext,
			}),
		);
		const input =
			failed === "resource" ? { ...job, resourceProfileRef: "other" } : job;
		const layout = {
			...network,
			storageClassName: failed === "storage" ? "another" : job.storageClassName,
		};
		save(files.capacity, {
			...projectTemplateCapacity(input, job.resources, pod, layout),
			...terminal,
			completedAt: now,
			maximumConcurrentExecutions: 1,
		});
		note("terminal", executionId);
		const resources = [
			"Pod",
			"Secret",
			"ServiceAccount",
			"PersistentVolumeClaim",
			"NetworkPolicy",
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
				failed === "cleanup" && kind === "Pod"
					? "cleanup-unverified"
					: "deleted",
		}));
		save(files.ownership, {
			schemaVersion: 1,
			kind: "ack-template-owned-resources",
			owner,
			templateId,
			sourceCommit,
			imageDigest,
			namespace,
			resources,
		});
		if (failed !== "cleanup") note("cleanup", executionId);
	}
}
