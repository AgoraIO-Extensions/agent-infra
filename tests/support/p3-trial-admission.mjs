// A managed runner owns one execution. Exercise its process-local receiver
// with a synthetic issuer and Host, leaving the V4 private handoff intact.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	connectInitialTrialReceiver,
	submitInitialTurn,
} from "../../deploy/ack/preview-initial-measurement.ts";
import { isolate, trialScope } from "./p3-initial-results.mjs";

const [id, mode] = process.argv.slice(2);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const root = fs.mkdtempSync(
	join(fs.realpathSync(tmpdir()), "trial-admission-"),
);
try {
	isolate(root);
	const directory = join(root, ".secrets/p3");
	process.env.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE = join(
		directory,
		"evidence.json",
	);
	fs.mkdirSync(join(directory, "material"), { recursive: true, mode: 0o700 });
	fs.writeFileSync(
		join(directory, "material/relay-key"),
		"synthetic-relay-credential-0123456789012345",
		{ mode: 0o600 },
	);
	const issues = trialScope();
	fs.writeFileSync(join(root, "scene"), JSON.stringify({ issues }));
	const issued = issues.find((row) => row.templateId === id);
	const {
		clusterUid,
		namespaceUid,
		installationId,
		configurationVersion,
		materialVersion,
		templateId,
		modelId,
		runtimeConfigVersion,
		modelOptionId,
		reasoningLevel,
	} = issued;
	const measurement = {
		measureId: randomUUID(),
		grantPublicKeySha256: hash("fixture"),
	};
	const executionId = "template-validation-" + measurement.measureId;
	const agentId = "template-validation-agent-" + id;
	const principalId = "isolated-validation-" + randomUUID();
	const validationContext = { clusterUid, namespaceUid, installationId };
	const job = { templateId, modelId, runtimeConfigVersion, validationContext };
	const reviewed = { action: "model", configurationVersion, materialVersion };
	const request = {
		schemaVersion: 4,
		requestId: randomUUID(),
		traceId: randomUUID(),
		principal: { kind: "application", id: principalId },
		executionSource: "eval",
		channelId: "isolated-template-validation",
		agentId,
		conversationId: randomUUID(),
		executionId,
		turnId: randomUUID(),
		sessionGeneration: 1,
		hostSessionRef: null,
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
		input: { text: "fixture", attachments: [] },
		selection: { schemaVersion: 1, modelOptionId, reasoningLevel },
		grant: {
			schemaVersion: 4,
			format: "runtime-execution-jws",
			token: "unsigned.unsigned.unsigned",
		},
	};
	const claims = {
		grantId: randomUUID(),
		requestDigest: hash(executionId),
		issuedAt: Date.now(),
		expiresAt: Date.now() + 30_000,
	};
	const intentSha256 = hash(JSON.stringify(request));
	const turn = { intentSha256, principalId, agentId, executionId };
	const calls = [];
	const answer = { accepted: executionId };
	const lost = new Error("lost after submission");
	const denied = { message: "PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE" };
	const live = { ...issued, ...turn, revoked: false };
	let late;
	let disconnect;
	function receive(lookup, accept) {
		assert(Object.isFrozen(lookup));
		assert.deepEqual(lookup, {
			...validationContext,
			configurationVersion,
			materialVersion,
			templateId,
			...turn,
		});
		calls.push("admit");
		if (mode === "lost decision") throw Error("private cause");
		if (mode === "disconnected") disconnect();
		if (mode === "late") {
			late = () => accept(live);
			return;
		}
		if (mode === "expiry") Date.now = () => issued.expiresAt;
		if (mode === "grant expired during admission")
			Date.now = () => claims.expiresAt;
		if (mode === "revoked") live.revoked = true;
		else if (Object.hasOwn(live, mode)) live[mode] = randomUUID();
		accept(live);
		assert.throws(() => accept(live));
		calls.push("duplicate refused");
		if (mode === "lost response") throw Error("after handoff");
	}
	const registered = { ...measurement };
	if (mode === "another execution") registered.measureId = randomUUID();
	if (mode === "another signer")
		registered.grantPublicKeySha256 = hash("other");
	if (mode === "SDK") job.transport = "paseo-sdk-pod";
	if (mode === "async receiver") {
		assert.throws(
			() => connectInitialTrialReceiver(registered, async () => {}),
			denied,
		);
	} else if (!["absent", "late registration"].includes(mode)) {
		disconnect = connectInitialTrialReceiver(registered, receive);
	}
	if (mode === "duplicate source")
		assert.throws(() => connectInitialTrialReceiver(measurement, receive));
	if (mode === "expired grant") claims.expiresAt = Date.now();
	if (mode === "missing evidence")
		delete process.env.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE;
	let checks = 0;
	const submit = () =>
		submitInitialTurn(
			measurement,
			join(root, "grant.pem"),
			intentSha256,
			"fixture",
			request,
			{
				job,
				window: {
					reviewed,
					check() {
						if (++checks === 2 && mode === "expired window")
							throw Error("reviewed window ended during projection");
						if (
							mode === "disconnect before send" &&
							fs.existsSync(join(root, "trace"))
						)
							disconnect();
					},
				},
				claims,
				async send(body) {
					assert.equal(body.businessRequest, request);
					assert.equal(
						hash(body.privateKeyField.keyDelivery.relayKey),
						issued.keySha256,
					);
					calls.push("send");
					if (mode === "lost response") throw lost;
					return answer;
				},
			},
		);
	const sent = mode === "accepted" || mode === "lost response";
	if (mode === "accepted") {
		const [first, second] = await Promise.allSettled([submit(), submit()]);
		assert.equal(first.value, answer);
		assert.equal(second.reason.message, denied.message);
	} else {
		const result = submit();
		if (mode === "late registration")
			assert.throws(
				() => connectInitialTrialReceiver(registered, receive),
				denied,
			);
		await assert.rejects(result, sent ? lost : denied);
	}
	if (mode === "late") assert.throws(late);
	assert.throws(
		() => connectInitialTrialReceiver(measurement, receive),
		denied,
	);
	await assert.rejects(submit(), denied);
	const trace = join(root, "trace");
	const opened = fs.existsSync(trace)
		? fs
				.readFileSync(trace, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line).step)
		: [];
	assert.deepEqual(
		opened,
		sent || mode === "disconnect before send" ? ["key"] : [],
	);
	const stopped = [
		"another execution",
		"another signer",
		"SDK",
		"absent",
		"duplicate source",
		"expired grant",
		"missing evidence",
		"expired window",
		"async receiver",
		"late registration",
	].includes(mode);
	assert.deepEqual(
		calls,
		sent ? ["admit", "send", "duplicate refused"] : stopped ? [] : ["admit"],
	);
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}
