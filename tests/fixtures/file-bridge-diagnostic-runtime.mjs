import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";

import * as runtime from "../../packages/agent-runtime/dist/index.mjs";
import * as contracts from "../../packages/contracts/dist/runtime/index.mjs";
import {
	fileBridgeProbeServicePort,
	fileExchangeStartupRejections,
	runFileBridgeOriginProbe,
} from "../support/runtime-file-bridge-probe.mjs";
import { ProbeStepFailure } from "../support/runtime-probe-diagnostics.mjs";

const [driver, namespace, imageReference, fault] = process.argv.slice(2);
const fetchLocal = globalThis.fetch;

function fileRequest(url, { body, ...options }) {
	return new Promise((resolve, reject) => {
		const request = httpRequest(url, options, async (response) => {
			const chunks = [];
			for await (const chunk of response) chunks.push(chunk);
			const status = response.statusCode;
			resolve(
				new Response(status === 204 ? null : Buffer.concat(chunks), { status }),
			);
		});
		request.on("error", reject);
		if (body) request.setHeader("content-length", Buffer.byteLength(body));
		request.end(body);
	});
}
let environment;
let lastTurn;
let executorPodUid;
let startupRejections = fileExchangeStartupRejections(namespace).length;
let filePort;
const phase = (exitCode, output, dataDirectory) => ({
	child: { exitCode, signalCode: null },
	record: { output },
	dataDirectory,
});
const processes = {
	outputs: [],
	spawn(args, env) {
		if (startupRejections > 0) {
			startupRejections--;
			return phase(
				1,
				'{"service":"agent-runtime-host","code":"RUNTIME_CONFIGURATION_INVALID"}',
			);
		}
		if (args[0] === "--session-executor") {
			if (args[1] === "init") return phase(0, "");
			if (env.AGENT_INFRA_RUNTIME_FILE_EXCHANGE_ORIGIN)
				return phase(1, "CODEX_EXECUTOR_STARTUP_FAILED");
			executorPodUid = env.AGENT_INFRA_RUNTIME_POD_UID;
			return phase(null, "");
		}
		environment = env;
		const dataDirectory = env.AGENT_INFRA_RUNTIME_DATA_DIR;
		const firstRejection = dataDirectory.endsWith(
			"/conversation-agent-exchange-rejected",
		);
		if (firstRejection && fault === "startup-exit") return phase(1, "");
		const configVersion =
			firstRejection && fault === "startup-config"
				? "wrong-version"
				: "file-bridge-probe-v4";
		return phase(
			null,
			JSON.stringify({ status: "ready", configVersion }),
			dataDirectory,
		);
	},
	async settle(phase) {
		if (phase.child.exitCode !== null) return phase.child.exitCode;
		if (
			fault === "exit" &&
			phase.dataDirectory === "/var/lib/agent-runtime/runtime"
		)
			return 7;
		if (
			fault === "turn-exit" &&
			phase.dataDirectory?.endsWith("/conversation-agent-positive")
		)
			return 7;
		return 0;
	},
	killAll() {},
};

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function submit({ businessRequest, privateKeyField }) {
	const { executionId, input, grant } = businessRequest;
	const [fileId] = input.attachments;
	const origin = new URL(environment.AGENT_INFRA_RUNTIME_FILE_EXCHANGE_ORIGIN);
	const request = (path, { headers, ...options } = {}) =>
		fileRequest(new URL(path, `http://127.0.0.1:${filePort}`), {
			...options,
			headers: {
				host: origin.host,
				authorization:
					"Bearer " +
					environment.AGENT_INFRA_RUNTIME_FILE_EXCHANGE_SERVICE_TOKEN,
				...headers,
			},
		});
	const exchange = (operation, fields) =>
		request("/internal/v1/files/runtime-exchange", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"idempotency-key": operation,
			},
			body: JSON.stringify({
				schemaVersion: 2,
				operation,
				idempotencyKey: operation,
				executionGrant: grant,
				...fields,
			}),
		});
	const reject = () =>
		Response.json({
			result: {
				outcome: "rejected",
				code: "RUNTIME_TURN_NOT_SUBMITTED",
				reason: "file_input_unavailable",
			},
		});
	const read = await exchange("read", { fileId });
	if (!read.ok) return reject();
	const access = await read.json();
	const content = await request(access.path, {
		headers: { "x-platform-file-grant": access.grant.token },
	});
	if (!content.ok) return reject();
	const bytes = Buffer.from(await content.arrayBuffer());
	const descriptor = access.file.descriptor;
	if (
		bytes.length !== descriptor.sizeBytes ||
		sha256(bytes) !== descriptor.sha256
	)
		return reject();
	const workspaceReference =
		".agent-infra/attachments/" +
		sha256(fileId).slice(0, 16) +
		"/" +
		descriptor.name;
	const model = JSON.parse(environment.AGENT_INFRA_RUNTIME_MODEL_CONFIG)
		.modelOptions[0];
	const modelPath = driver === "codex" ? "/responses" : "/v1/messages";
	const answer = await fetchLocal(`${model.endpoint}${modelPath}`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${privateKeyField.keyDelivery.relayKey}`,
		},
		body: JSON.stringify({ model: model.model, workspaceReference }),
	});
	assert.equal(answer.status, 200);
	await answer.text();

	const result = await exchange("result", { descriptor, workspaceReference });
	assert.equal(result.status, 200);
	const write = await result.json();
	const auth = { "x-platform-file-grant": write.grant.token };
	const put = await request(write.path, {
		method: "PUT",
		headers: { ...auth, "content-type": descriptor.mediaType },
		body: bytes,
	});
	assert.equal(put.status, 204);
	const complete = await request(write.path.replace(/content$/, "complete"), {
		method: "POST",
		headers: auth,
		body: JSON.stringify({ accessId: write.accessId, schemaVersion: 1 }),
	});
	assert.equal(complete.status, 200);
	await complete.text();

	const event = (type, payload, schemaVersion) => ({
		schemaVersion,
		executionId,
		type,
		payload,
		occurredAt: "2026-12-13T00:00:00Z",
		adapterEventKey: type,
		cursor: `cursor-${type}`,
	});
	const agentPositive = executionId === "execution-agent-positive";
	const omitFile =
		fault === executionId ||
		(agentPositive && ["file-count", "truncated"].includes(fault));
	const fileName =
		agentPositive && fault === "file-payload"
			? "synthetic-other.csv"
			: descriptor.name;
	lastTurn = {
		schemaVersion: 4,
		hostSessionRef: "synthetic-session",
		executionId,
		events: [
			...(omitFile
				? []
				: [
						event(
							"file",
							{
								fileId: write.file.fileId,
								name: fileName,
								mimeType: descriptor.mediaType,
								sizeBytes: descriptor.sizeBytes,
								workspaceReference,
							},
							2,
						),
					]),
			event("completed", { status: "completed" }, 1),
		],
	};
	return Response.json({
		hostSessionRef: lastTurn.hostSessionRef,
		result: { outcome: "accepted" },
	});
}

globalThis.fetch = async (url, options) => {
	const path = new URL(url).pathname;
	if (path === "/status")
		return Response.json({ ready: true, podUid: executorPodUid });
	if (path === "/internal/runtime/v1/readiness") {
		const { grant, ...binding } = JSON.parse(options.body);
		assert.ok(grant);
		return Response.json({
			...binding,
			core: "passed",
			capabilities: {
				modelSelection: true,
				attachments: true,
				resultFiles: true,
				connection: false,
				supplementaryInstruction: false,
			},
		});
	}
	if (path === "/internal/runtime/v4/turns") {
		const input = JSON.parse(options.body);
		if (input.businessRequest.executionId === "execution-agent-business-denied")
			return Response.json({ code: "RUNTIME_GRANT_INVALID" }, { status: 403 });
		if (
			fault === "nested" &&
			input.businessRequest.executionId === "execution-agent-positive"
		) {
			throw new Error("synthetic request body", {
				cause: Object.assign(new Error("synthetic-token /private/synthetic"), {
					stage: "file-bridge-agent-stop",
					qualificationOutcome: "unexpected-exit",
					diagnostic: { status: "failed", stage: "file-bridge-agent-stop" },
				}),
			});
		}
		if (
			fault === "rejection" &&
			input.businessRequest.executionId === "execution-agent-exchange-rejected"
		)
			return Response.json({ result: { outcome: "rejected" } });
		return submit(input);
	}
	if (path === "/internal/runtime/v4/events/read") {
		if (
			fault === "invalid-replay" &&
			lastTurn.executionId === "execution-agent-positive"
		)
			return Response.json({
				...lastTurn,
				extra: "synthetic-token /private/synthetic",
			});
		return Response.json(lastTurn);
	}
	throw new Error("unexpected synthetic Host request");
};

try {
	const evidence = await runFileBridgeOriginProbe({
		driver,
		namespace,
		imageReference,
		contracts,
		runtime,
		processes,
		lookupAddress: async () => ({ address: "127.0.0.1" }),
		listenServer: async (server, port) => {
			// The synthetic Host uses ephemeral loopback sockets and retains the
			// Service Host header. Meta tests share a runner with other listeners.
			await new Promise((resolve, reject) => {
				server.once("error", reject);
				server.listen(0, "127.0.0.1", resolve);
			});
			const bound = server.address().port;
			if (port === fileBridgeProbeServicePort) filePort = bound;
			return bound;
		},
	});
	console.log(JSON.stringify(evidence));
} catch (error) {
	if (!(error instanceof ProbeStepFailure)) throw error;
	const diagnostic = JSON.stringify(error.diagnostic);
	console.error(fault === "truncated" ? diagnostic.slice(0, -1) : diagnostic);
	process.exitCode = 1;
}
