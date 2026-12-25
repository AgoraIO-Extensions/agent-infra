// Negative controls only. Count both process starts and the two IPC receivers
// independently. Never produce a successful measurement or an archive.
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
	: initialRelay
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
			containerSha256: hash(randomUUID()),
			...network,
		}),
	});
	note("intent", executionId);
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
	process.exitCode = fault?.kind === "empty-exit" ? 0 : 1;
}
