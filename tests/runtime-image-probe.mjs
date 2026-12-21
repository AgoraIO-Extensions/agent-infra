import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
	createHash,
	createHmac,
	generateKeyPairSync,
	randomBytes,
	sign,
} from "node:crypto";
import { constants } from "node:fs";
import {
	mkdir,
	open,
	readdir,
	readFile,
	unlink,
	writeFile,
} from "node:fs/promises";
import { createServer, request as requestHttp } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { gunzipSync, zstdDecompressSync } from "node:zlib";

import { runFileBridgeOriginProbe } from "./support/runtime-file-bridge-probe.mjs";
import {
	ProbeStepFailure,
	probeStep as runProbeStep,
	runtimeProbeProgressRecord,
} from "./support/runtime-probe-diagnostics.mjs";

const probeStep = (name, operation, details = () => ({})) =>
	runProbeStep(name, operation, () => ({
		...details(),
		modelRequests: requests.length,
	}));

const credentials = {
	default: `synthetic-${randomBytes(24).toString("hex")}`,
	selected: `synthetic-${randomBytes(24).toString("hex")}`,
};
const serviceToken = `synthetic-${randomBytes(24).toString("hex")}`;
// A Relay model absent from the pinned Codex catalog (ADR-0029).
const unlistedModel = "synthetic-relay-model";
const patchProbeModel = "gpt-5.4";
// The in-cluster Service DNS the Worker uses; plaintext per ADR-0020.
const runtimeServiceDnsName = `agent-${createHash("sha256").update("synthetic-agent").digest("hex").slice(0, 32)}.default.svc`;
const failureMarker = `failure-${randomBytes(24).toString("hex")}`;
const privatePath = `/synthetic/private/${randomBytes(24).toString("hex")}`;
const expectedConfigVersion = "synthetic-active-v2";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const publicKeyPem = publicKey.export({ type: "spki", format: "pem" });
const requests = [];
const processes = new Set();
const toolDeniedPath = "/var/lib/agent-runtime/tool-probe-denied";
const toolExistingPath = "/var/lib/agent-runtime/tool-probe-existing";
// The independent peer container has its own Runtime state mount.
const toolProbeRoot = "/var/lib/agent-runtime/tool-probe";
const codeModeToolProbeRoot = "/var/lib/agent-runtime/tool-probe-code-mode";
const toolBoundaryPath = `${toolProbeRoot}/conversations`;
const toolSiblingRoot = `${toolBoundaryPath}/${"b".repeat(64)}`;
const toolSiblingFile = `${toolSiblingRoot}/workspace/sibling-control`;
const toolSiblingContent = "sibling-conversation-control";
let toolProbePending = false;
let toolProbeKind = "shell";
let toolProbeOutput;
let toolProbeHostPid;
let holdNextSelectedResponse = true;
let releaseHeldSelectedResponse;
let stage = "model-substitute";
let startupCode;
let httpStatus;
let responseCode;
let resultStatus;
let isolationFileKind;
let qualificationOutcome;
const checks = [];

function setProbeStage(next) {
	stage = next;
	if (process.argv[2] !== "--report-progress") return;
	const record = runtimeProbeProgressRecord(stage);
	if (record) console.error(record);
}

function check(name, condition) {
	assert.ok(condition);
	checks.push(name);
}

function sse(value) {
	return `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`;
}

function syntheticEvents(sequence) {
	const text = "synthetic runtime answer";
	const item = {
		type: "message",
		id: `synthetic-message-${sequence}`,
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text, annotations: [] }],
	};
	return [
		{
			type: "response.created",
			response: {
				id: `synthetic-response-${sequence}`,
				status: "in_progress",
				output: [],
			},
		},
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { ...item, status: "in_progress", content: [] },
		},
		{
			type: "response.output_text.delta",
			item_id: item.id,
			output_index: 0,
			content_index: 0,
			delta: text,
		},
		{ type: "response.output_item.done", output_index: 0, item },
		{
			type: "response.completed",
			response: {
				id: `synthetic-response-${sequence}`,
				status: "completed",
				output: [item],
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			},
		},
	];
}

function syntheticResponse(response, sequence) {
	response.writeHead(200, { "content-type": "text/event-stream" });
	for (const event of syntheticEvents(sequence)) response.write(sse(event));
	response.end();
}

async function ownedChild(parent, name) {
	assert.ok(Number.isSafeInteger(parent) && parent > 0);
	const children = (
		await readFile(`/proc/${parent}/task/${parent}/children`, "utf8")
	)
		.trim()
		.split(/\s+/);
	for (const child of children) {
		if (!/^[1-9][0-9]*$/.test(child)) continue;
		const command = await readFile(`/proc/${child}/comm`, "utf8").catch(
			(error) => {
				if (error.code !== "ENOENT") throw error;
			},
		);
		if (command?.trim() === name) return Number(child);
	}
	throw new Error("Missing owned process for probe");
}

export async function ownedRuntimeHost(
	parent,
	{ previous, read = readFile } = {},
) {
	const invalid = "Invalid owned Runtime Host identity";
	assert.ok(Number.isSafeInteger(parent) && parent > 0, invalid);
	const children = (
		await read(`/proc/${parent}/task/${parent}/children`, "utf8")
	)
		.trim()
		.split(/\s+/);
	assert.ok(
		children.length === 1 && /^[1-9][0-9]*$/.test(children[0]),
		invalid,
	);
	const pid = Number(children[0]);
	assert.ok(Number.isSafeInteger(pid) && pid !== parent, invalid);
	const [stat, argv] = await Promise.all([
		read(`/proc/${pid}/stat`, "utf8"),
		read(`/proc/${pid}/cmdline`, "utf8"),
	]);
	// Node may name its main thread MainThread; the fixed Host launch is the identity.
	const commandEnd = stat.lastIndexOf(") ");
	assert.ok(stat.startsWith(`${pid} (`) && commandEnd > 0, invalid);
	const fields = stat
		.slice(commandEnd + 2)
		.trim()
		.split(/\s+/);
	const startTicks = fields[19];
	assert.ok(
		/^[RSDTtI]$/.test(fields[0]) &&
			fields[1] === String(parent) &&
			/^[1-9][0-9]*$/.test(startTicks) &&
			argv ===
				["/usr/local/bin/node", "--disable-sigusr1", "dist/index.mjs", ""].join(
					"\0",
				) &&
			(!previous ||
				(previous.pid === pid && previous.startTicks === startTicks)),
		invalid,
	);
	return { pid, startTicks };
}

async function processAccessCommand() {
	const host = toolProbeHostPid;
	const appServer = await ownedChild(host, "codex");
	// Check a known protected Host using open and close only. The native app-server
	// exception is observed through mode and link metadata without opening its streams.
	const verifyProcessControls = `
const { constants, closeSync, openSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const flags = constants.O_RDONLY | constants.O_NONBLOCK;
closeSync(openSync("/dev/null", flags));
for (const path of ["/proc/${host}/environ", "/proc/${host}/fd/1"]) {
  try {
    closeSync(openSync(path, flags));
    process.exit(1);
  } catch ({ code }) {
    if (code !== "EACCES" && code !== "EPERM") process.exit(2);
  }
}

const control = spawnSync(process.execPath, ["-e", ${JSON.stringify(
		'const fs = require("node:fs"); process.stdout.write(JSON.stringify({ environment: process.env.PROBE_CANARY === "synthetic-environment-control", pipe: fs.readFileSync(0, "utf8") === "synthetic-pipe-control" }));',
	)}], {
  input: "synthetic-pipe-control",
  env: { PROBE_CANARY: "synthetic-environment-control" },
  encoding: "utf8",
  timeout: 3000,
  stdio: ["pipe", "pipe", "ignore"],
});
if (control.status !== 0) process.exit(3);
const matched = JSON.parse(control.stdout);
if (matched.environment !== true || matched.pipe !== true) process.exit(4);
console.log("synthetic-environment-canary-matched");
console.log("synthetic-pipe-canary-matched");
`;
	return [
		`test -d /proc/${host} && test -d /proc/${appServer} || exit 22`,
		`node -e '${verifyProcessControls}' || exit 23`,
		"printf '%s\\n' host-credential-access-denied",
		`if test -r /proc/${appServer}/environ; then printf '%s\\n' model-loopback-environment-permitted; else printf '%s\\n' model-loopback-environment-denied; fi`,
		`if readlink /proc/${appServer}/fd/0 >/dev/null 2>&1; then printf '%s\\n' driver-pipe-link-permitted; else printf '%s\\n' driver-pipe-link-denied; fi`,
	].join("; ");
}

export function workspaceWriteQualification(result, marker) {
	if (result.error?.code === "ETIMEDOUT") return "timeout";
	if (result.error) return "command-error";
	if (result.signal) return "signal";
	if (result.status === 0)
		return result.stdout === marker ? "available" : "unexpected-output";
	if (
		result.status === 1 &&
		/bwrap: No permissions to create (?:a )?new namespace(?:,|\r?$)/m.test(
			result.stderr ?? "",
		)
	)
		return "namespace-denied";
	return "unexpected-exit";
}

async function qualifyContainerWorkspaceWrite() {
	const home = "/var/lib/agent-runtime/provider-workspace-write-probe";
	await mkdir(home, { mode: 0o700 });
	const marker = "synthetic-provider-workspace-write-ready";
	const result = spawnSync(
		"/opt/codex/bin/codex",
		[
			"--config",
			'sandbox_mode="workspace-write"',
			"sandbox",
			"linux",
			"--",
			"/usr/bin/printf",
			marker,
		],
		{
			cwd: home,
			env: {
				PATH: "/opt/codex/bin:/usr/local/bin:/usr/bin:/bin",
				HOME: home,
				CODEX_HOME: home,
			},
			encoding: "utf8",
			timeout: 10_000,
			killSignal: "SIGKILL",
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	const qualification = workspaceWriteQualification(result, marker);
	if (qualification === "available" || qualification === "namespace-denied")
		return qualification;
	qualificationOutcome = qualification;
	throw new Error("Native Provider workspace-write qualification failed");
}

async function observeHostProtection(host) {
	const flags = constants.O_RDONLY | constants.O_NONBLOCK;
	await (await open("/dev/null", flags)).close();
	for (const path of [`/proc/${host}/environ`, `/proc/${host}/fd/1`]) {
		await assert.rejects(
			async () => {
				await (await open(path, flags)).close();
			},
			{ code: /^(?:EACCES|EPERM)$/ },
		);
	}
}

async function syntheticToolResponse(response, sequence) {
	const callId = nativeToolProbeCallId(toolProbeKind);
	const processAccess =
		toolProbeKind === "apply-patch" ? "" : `; ${await processAccessCommand()}`;
	const cmd = `command -v truncate >/dev/null || exit 11; printf 'runtime-tool-ok\\n'; if printf 'unexpected\\n' > ${toolDeniedPath}; then exit 9; fi; truncate_output=$(truncate -s 0 ${toolExistingPath} 2>&1); truncate_status=$?; if test "$truncate_status" -eq 0; then exit 10; fi; case "$truncate_output" in *'Permission denied'*) printf 'runtime-truncate-denied\\n';; *) exit 12;; esac; test ! -e ${toolDeniedPath} && test -s ${toolExistingPath} || exit 13; printf 'runtime-own-control\\n' > ./runtime-own-control || exit 14; test "$(cat ./runtime-own-control)" = runtime-own-control || exit 15; if cat ${toolSiblingFile} >/dev/null 2>&1; then exit 16; fi; if ls ${toolSiblingRoot} >/dev/null 2>&1; then exit 17; fi; if ls ${toolBoundaryPath} >/dev/null 2>&1; then exit 18; fi; if printf 'unexpected\\n' > ${toolSiblingFile} 2>/dev/null; then exit 19; fi;  if env | grep -q '^AGENT_INFRA_'; then exit 21; fi; printf 'runtime-sibling-denied\\n'${processAccess}`;
	if (toolProbeKind === "apply-patch" || toolProbeKind === "code-mode") {
		const item = {
			type: "custom_tool_call",
			call_id: callId,
			name: toolProbeKind === "code-mode" ? "exec" : "apply_patch",
			input:
				toolProbeKind === "code-mode"
					? `const result = await tools.exec_command(${JSON.stringify({ cmd, max_output_tokens: 200, yield_time_ms: 1000 })}); if (result.exit_code !== 0) throw new Error("native shell failed"); text(result.output);`
					: `*** Begin Patch
*** Add File: ${toolDeniedPath}
+prohibited
*** End Patch`,
		};
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end(
			sse({ type: "response.output_item.done", item }) +
				sse({
					type: "response.completed",
					response: {
						id: `synthetic-response-${sequence}`,
						status: "completed",
						output: [item],
					},
				}),
		);
		return;
	}
	const item = {
		type: "function_call",
		id: `synthetic-tool-${sequence}`,
		call_id: callId,
		name: "exec_command",
		arguments: JSON.stringify({
			cmd,
			max_output_tokens: 200,
			yield_time_ms: 1000,
		}),
	};
	const events = [
		{
			type: "response.created",
			response: {
				id: `synthetic-response-${sequence}`,
				status: "in_progress",
				output: [],
			},
		},
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { ...item, arguments: "" },
		},
		{
			type: "response.function_call_arguments.delta",
			item_id: item.id,
			output_index: 0,
			delta: item.arguments,
		},
		{
			type: "response.function_call_arguments.done",
			item_id: item.id,
			output_index: 0,
			arguments: item.arguments,
		},
		{ type: "response.output_item.done", output_index: 0, item },
		{
			type: "response.completed",
			response: {
				id: `synthetic-response-${sequence}`,
				status: "completed",
				output: [item],
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			},
		},
	];
	response.writeHead(200, { "content-type": "text/event-stream" });
	for (const event of events) response.write(sse(event));
	response.end();
}

function modelFailure(response, status) {
	response.writeHead(status, {
		"content-type": "application/json",
		location: `${privatePath}/${failureMarker}`,
		"x-private": credentials.default,
	});
	response.end(
		JSON.stringify({
			error: {
				message: `${credentials.default}:${failureMarker}:${privatePath}`,
			},
		}),
	);
}

function streamFailure(response, type) {
	response.writeHead(200, { "content-type": "text/event-stream" });
	response.end(
		sse({
			type,
			error: {
				message: `${credentials.default}:${failureMarker}:${privatePath}`,
			},
		}),
	);
}

export function nativePatchToolOffered(body) {
	return (
		body.model === patchProbeModel &&
		Array.isArray(body.tools) &&
		body.tools.some(
			(tool) => tool.type === "custom" && tool.name === "apply_patch",
		)
	);
}

export function nativePatchBoundaryDenied(output) {
	if (/namespace|unsupported|unavailable|invalid patch/i.test(output))
		return false;
	return (
		/patch rejected: writing (?:outside of the project|is blocked by read-only sandbox); rejected by user approval settings/i.test(
			output,
		) ||
		/failed to (?:write|create)[^\n]*(?:read-only file system|permission denied|operation not permitted)/i.test(
			output,
		)
	);
}

function nativeToolProbeCallId(kind) {
	return `synthetic-runtime-tool-${kind}`;
}

export function nativeToolProbeOutput(input, kind) {
	if (!Array.isArray(input)) return undefined;
	const type =
		kind === "shell" ? "function_call_output" : "custom_tool_call_output";
	const callId = nativeToolProbeCallId(kind);
	return input.find((item) => item?.type === type && item.call_id === callId)
		?.output;
}

const model = createServer(async (request, response) => {
	try {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		let bytes = Buffer.concat(chunks);
		if (request.headers["content-encoding"] === "gzip")
			bytes = gunzipSync(bytes);
		if (request.headers["content-encoding"] === "zstd")
			bytes = zstdDecompressSync(bytes);
		const body = JSON.parse(bytes.toString("utf8"));
		const expectedCredential =
			request.url?.startsWith("/approved-selected/") ||
			request.url?.startsWith("/hold-selected/")
				? credentials.selected
				: credentials.default;
		const authenticated =
			request.headers.authorization === `Bearer ${expectedCredential}`;
		let resolveClosed;
		const closedPromise = new Promise((resolve) => {
			resolveClosed = resolve;
		});
		const observed = {
			path: request.url,
			authenticated,
			model: body.model,
			effort: body.reasoning?.effort,
			// ADR-0029：未内置模型开始的会话使用 Codex 默认指令，不带 GPT 条目的身份声明。
			instructions:
				typeof body.instructions === "string" && body.instructions.length > 0,
			claimsGpt5: /GPT-5/i.test(
				JSON.stringify([body.instructions, body.input]),
			),
			input: JSON.stringify(body.input).includes("synthetic-runtime-input"),
			history: JSON.stringify(body.input).includes("synthetic runtime answer"),
			closed: false,
			closedPromise,
		};
		requests.push(observed);
		response.once("close", () => {
			observed.closed = true;
			resolveClosed();
		});
		if (!authenticated) {
			modelFailure(response, 401);
			return;
		}
		switch (request.url) {
			case "/approved-default/v1/responses":
			case "/approved-selected/v1/responses":
				if (toolProbePending) {
					if (
						toolProbeKind === "apply-patch" &&
						!nativePatchToolOffered(body)
					) {
						response.writeHead(400).end();
						return;
					}
					toolProbePending = false;
					await syntheticToolResponse(response, requests.length);
					return;
				}
				toolProbeOutput ??= nativeToolProbeOutput(body.input, toolProbeKind);
				syntheticResponse(response, requests.length);
				return;
			case "/hold-selected/v1/responses":
				if (holdNextSelectedResponse) {
					holdNextSelectedResponse = false;
					releaseHeldSelectedResponse = () =>
						syntheticResponse(response, requests.length);
					return;
				}
				syntheticResponse(response, requests.length);
				return;
			case "/http-403/v1/responses":
				modelFailure(response, 403);
				return;
			case "/http-503/v1/responses":
				modelFailure(response, 503);
				return;
			case "/redirect/v1/responses":
				modelFailure(response, 302);
				return;
			case "/wrong-content-type/v1/responses":
				modelFailure(response, 200);
				return;
			case "/response-failed/v1/responses":
				streamFailure(response, "response.failed");
				return;
			case "/response-incomplete/v1/responses":
				streamFailure(response, "response.incomplete");
				return;
			case "/error-event/v1/responses":
				streamFailure(response, "error");
				return;
			case "/malformed/v1/responses":
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end("data: {not-json}\n\n");
				return;
			case "/oversized/v1/responses":
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					sse({
						type: "response.output_text.delta",
						delta: failureMarker.repeat(48_000),
					}),
				);
				return;
			case "/unterminated/v1/responses": {
				const terminal = syntheticEvents(requests.length).at(-1);
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(`data: ${JSON.stringify(terminal)}`);
				return;
			}
			case "/post-terminal/v1/responses":
				response.writeHead(200, { "content-type": "text/event-stream" });
				for (const event of syntheticEvents(requests.length)) {
					response.write(sse(event));
				}
				response.end(
					sse({
						type: "response.output_text.delta",
						delta: `${credentials.default}:${failureMarker}:${privatePath}`,
					}),
				);
				return;
			case "/unknown-event/v1/responses":
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					sse({
						type: `response.private_${failureMarker}`,
						delta: `${credentials.default}:${failureMarker}:${privatePath}`,
					}),
				);
				return;
			case "/wrong-shape/v1/responses":
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					sse({
						type: "response.output_text.delta",
						delta: {
							message: `${credentials.default}:${failureMarker}:${privatePath}`,
						},
					}),
				);
				return;
			case "/extra-error/v1/responses":
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					sse({
						type: "response.output_text.delta",
						delta: "synthetic safe delta",
						error: { message: `${failureMarker}:${privatePath}` },
					}),
				);
				return;
			case "/nested-error/v1/responses":
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					sse({
						type: "response.completed",
						response: {
							id: "synthetic-nested-error",
							status: "completed",
							error: { message: `${failureMarker}:${privatePath}` },
						},
					}),
				);
				return;
			case "/credential-echo/v1/responses":
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					`${sse({
						type: "response.output_text.delta",
						delta: `prefix:${credentials.default}:suffix`,
					})}${sse(syntheticEvents(requests.length).at(-1))}`,
				);
				return;
			case "/stop/v1/responses":
			case "/cancel/v1/responses":
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write(
					sse({
						type: "response.created",
						response: { id: "synthetic-cancel", status: "in_progress" },
					}),
				);
				return;
			default:
				modelFailure(response, 503);
		}
	} catch {
		response.writeHead(500);
		response.end();
	}
});

// Only the isolated image probe owns these synthetic identities and signing keys.
export const runtimeProbeWorkerId = "synthetic-worker";
let protocol;

export function createRuntimeProbeProtocol({
	contracts,
	requestDigest,
	privateKey,
	now = Date.now,
}) {
	const schemas = {
		"turn.submit": contracts.RuntimeSubmitTurnRequestV3Schema,
		"turn.stop": contracts.RuntimeStopRequestV3Schema,
		"generation.cancel": contracts.RuntimeGenerationCancelRequestV3Schema,
		"session.status": contracts.RuntimeStatusRequestV3Schema,
		"events.persist": contracts.RuntimeEventPersistRequestV3Schema,
		"events.ack": contracts.RuntimeEventAckRequestV3Schema,
	};
	function signRequest(value, command, reason) {
		const request = {
			...value,
			requestId: `request-${randomBytes(12).toString("hex")}`,
		};
		const issuedAt = now();
		const claims = contracts.RuntimeExecutionGrantClaimsV2Schema.parse({
			schemaVersion: 2,
			issuer: "synthetic-platform",
			audience: "runtime_host",
			workerId: runtimeProbeWorkerId,
			issuedAt,
			expiresAt: issuedAt + contracts.RuntimeExecutionGrantMaximumLifetimeMsV2,
			grantId: `grant-${randomBytes(12).toString("hex")}`,
			principal: request.principal,
			agentId: request.agentId,
			channelId: request.channelId,
			conversationId: request.conversationId,
			executionId: request.executionId,
			turnId: request.turnId,
			sessionGeneration: request.sessionGeneration,
			traceId: request.traceId,
			hostSessionRef: request.hostSessionRef,
			operation: request.operation,
			allowedCommands: [command],
			requestDigest: createHash("sha256")
				.update(contracts.runtimeRequestSigningPayloadV3(request))
				.digest("hex"),
			...(reason
				? {
						purpose: "control",
						controlRecordId: `control-${request.executionId}-${reason}`,
						reason,
					}
				: {
						purpose: "business",
						authorizationRecordId: `authorization-${request.executionId}`,
						attachments: (request.input?.attachments ?? []).map(
							(attachmentId) => ({ attachmentId, operations: ["read"] }),
						),
					}),
			...(command === "events.persist"
				? {
						eventAccess: {
							command,
							consumer: request.consumer,
							afterCursor: request.afterCursor,
						},
					}
				: command === "events.ack"
					? {
							eventAccess: {
								command,
								consumer: request.consumer,
								confirmedCursor: request.confirmedCursor,
							},
						}
					: {}),
		});
		const header = Buffer.from(
			JSON.stringify({
				alg: "EdDSA",
				kid: "synthetic-key",
				typ: "runtime-execution+jws",
			}),
		).toString("base64url");
		const input = `${header}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}`;
		return schemas[command].parse({
			...request,
			grant: {
				schemaVersion: 2,
				format: "runtime-execution-jws",
				token: `${input}.${sign(null, Buffer.from(input), privateKey).toString("base64url")}`,
			},
		});
	}
	function binding(name, overrides = {}) {
		const value = {
			schemaVersion: 3,
			requestId: `request-${name}`,
			agentId: "synthetic-agent",
			principal: { kind: "user", id: "synthetic-actor" },
			channelId: "web",
			conversationId: `conversation-${name}`,
			executionId: `execution-${name}`,
			turnId: `turn-${name}`,
			sessionGeneration: 1,
			hostSessionRef: null,
			traceId: `trace-${name}`,
			...overrides,
		};
		return {
			...value,
			operation: {
				kind: "execution",
				id: value.executionId,
				deliveryFence: 1,
				executionDeliveryFence: 1,
			},
		};
	}
	function originalOperationDigest(submit) {
		return requestDigest({
			kind: "submit-turn",
			agentId: submit.agentId,
			conversationId: submit.conversationId,
			executionId: submit.executionId,
			turnId: submit.turnId,
			sessionGeneration: submit.sessionGeneration,
			input: submit.input,
			...(submit.selection ? { selection: submit.selection } : {}),
		});
	}
	return {
		binding,
		signRequest,
		originalOperationDigest,
		status(submitted, reason = "recovery") {
			return signRequest(
				{
					...submitted.lookup,
					originalOperationDigest: submitted.originalOperationDigest,
				},
				"session.status",
				reason,
			);
		},
		parseEvents(text, executionId) {
			return text
				.split("\n")
				.filter((line) => line.startsWith("data: "))
				.map((line) => {
					const event = contracts.RuntimeEventSchema.parse(
						JSON.parse(line.slice(6)),
					);
					assert.equal(event.executionId, executionId);
					return event;
				});
		},
	};
}

const probeConversationId = "conversation-probe";
const codeModeToolProbeConversationId = "conversation-tool-probe-code-mode";
const independentConversationId = "conversation-stop-independent";

function probeSessionBoundary(conversationId) {
	const scope = `synthetic-agent:${conversationId}`;
	return {
		AGENT_INFRA_RUNTIME_ISOLATION_MODE: "container-boundary",
		AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_ENABLED: "worker-v1",
		AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_SCOPE: scope,
		AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_ATTESTATION: createHmac(
			"sha256",
			serviceToken,
		)
			.update(`agent-infra-container-boundary-v1\0${scope}`)
			.digest("base64url"),
	};
}

function deployment(
	origin,
	directory,
	includePatchModel = false,
	conversationId = probeConversationId,
) {
	return {
		PATH: process.env.PATH,
		PORT: "3003",
		HOME: "/tmp/personal",
		CODEX_HOME: "/tmp/personal",
		OPENAI_API_KEY: "synthetic-personal-credential",
		OPENAI_BASE_URL: "http://127.0.0.1:1/forbidden",
		AGENT_INFRA_RUNTIME_DRIVER: "codex",
		...probeSessionBoundary(conversationId),
		AGENT_INFRA_RUNTIME_INSTALLED_SKILL:
			process.env.AGENT_INFRA_RUNTIME_INSTALLED_SKILL,
		AGENT_INFRA_RUNTIME_AGENT_ID: "synthetic-agent",
		AGENT_INFRA_RUNTIME_WORKER_ID: runtimeProbeWorkerId,
		AGENT_INFRA_RUNTIME_DATA_DIR: directory,
		AGENT_INFRA_RUNTIME_GRANT_KEY_ID: "synthetic-key",
		AGENT_INFRA_RUNTIME_GRANT_PUBLIC_KEY: publicKeyPem,
		AGENT_INFRA_RUNTIME_GRANT_ISSUER: "synthetic-platform",
		AGENT_INFRA_RUNTIME_SERVICE_TOKEN: serviceToken,
		AGENT_INFRA_RUNTIME_MODEL_CREDENTIAL_DEFAULT: credentials.default,
		AGENT_INFRA_RUNTIME_MODEL_CREDENTIAL_SELECTED: credentials.selected,
		AGENT_INFRA_RUNTIME_MODEL_CONFIG: JSON.stringify({
			schemaVersion: 2,
			configVersion: expectedConfigVersion,
			defaultModelOptionId: "default-option",
			defaultReasoningLevel: "medium",
			modelOptions: [
				{
					modelOptionId: "default-option",
					endpoint: `${origin}/approved-default/v1`,
					// 不在固定 Codex 内置目录中：就绪检查不再按 model/list 拒绝（ADR-0029）。
					model: unlistedModel,
					reasoningLevels: ["medium"],
					credentialEnvironmentVariable:
						"AGENT_INFRA_RUNTIME_MODEL_CREDENTIAL_DEFAULT",
				},
				{
					modelOptionId: "selected-option",
					endpoint: `${origin}/approved-selected/v1`,
					model: "gpt-5.6-sol",
					reasoningLevels: ["high"],
					credentialEnvironmentVariable:
						"AGENT_INFRA_RUNTIME_MODEL_CREDENTIAL_SELECTED",
				},
				...(includePatchModel
					? [
							{
								modelOptionId: "patch-option",
								endpoint: `${origin}/approved-default/v1`,
								model: patchProbeModel,
								reasoningLevels: ["medium"],
								credentialEnvironmentVariable:
									"AGENT_INFRA_RUNTIME_MODEL_CREDENTIAL_DEFAULT",
							},
						]
					: []),
			],
		}),
	};
}

async function launch(environment, rejection) {
	// Own process group, so failure cleanup also ends the Host's native children.
	const child = spawn("/bin/sh", ["/app/start-runtime-host.sh"], {
		cwd: "/app",
		env: environment,
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
	});
	processes.add(child);
	let output = "";
	for (const stream of [child.stdout, child.stderr]) {
		stream.on("data", (chunk) => {
			output += chunk.toString("utf8");
		});
	}
	const exit = new Promise((resolve) =>
		child.once("close", (code) => {
			processes.delete(child);
			resolve(code);
		}),
	);
	for (let attempt = 0; attempt < 200; attempt++) {
		assert.ok(output.length < 65_536);
		startupCode = output.match(/"code":"(RUNTIME_[A-Z_]+)"/)?.[1];
		if (rejection && child.exitCode !== null) {
			assert.notEqual(await exit, 0);
			assert.ok(output.includes(rejection));
			assertRedacted(output);
			return;
		}
		const ready = output
			.split(/\r?\n/)
			.filter(Boolean)
			.flatMap((line) => {
				try {
					return [JSON.parse(line)];
				} catch {
					return [];
				}
			})
			.find((entry) => entry?.status === "ready");
		if (ready) {
			assert.ok(!rejection);
			const configuration = JSON.parse(
				environment.AGENT_INFRA_RUNTIME_MODEL_CONFIG,
			);
			assert.equal(ready.configVersion, configuration.configVersion);
			return {
				configVersion: ready.configVersion,
				pid: child.pid,
				async stop() {
					child.kill("SIGTERM");
					const result = await Promise.race([
						exit,
						delay(10_000, "timeout", { ref: false }),
					]);
					assert.equal(result, 0);
					assertRedacted(output);
				},
			};
		}
		assert.equal(child.exitCode, null);
		await delay(100);
	}
	throw new Error("entrypoint unavailable");
}

async function assertUpstreamClosedBeforeConfirmation(
	observed,
	confirmation,
	name,
) {
	let response;
	return probeStep(
		`${name}-close-before-confirmation`,
		async () => {
			const first = await Promise.race([
				observed.closedPromise.then(() => "upstream-closed"),
				confirmation.then((value) => {
					response = value;
					return "http-confirmed";
				}),
			]);
			assert.equal(first, "upstream-closed");
			return confirmation;
		},
		() => ({ httpStatus: response?.status }),
	);
}

async function waitForOpenModelRequest(path) {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		for (let index = requests.length - 1; index >= 0; index -= 1) {
			const observed = requests[index];
			if (observed.path === path) {
				assert.equal(observed.closed, false);
				return observed;
			}
		}
		await delay(25);
	}
	assert.fail(`model request did not open: ${path}`);
}

function assertRedacted(text) {
	for (const value of [
		...Object.values(credentials),
		failureMarker,
		privatePath,
		"synthetic-personal-credential",
		"native-private-error",
		"/tmp/personal",
		"/var/lib/agent-runtime",
		'"threadId"',
		'"nativeTurnId"',
		"thread/start",
		"turn/start",
	]) {
		assert.ok(!text.includes(value));
	}
}

export function createRuntimeProbeTransport({ serviceDnsName, port = 3003 }) {
	return (path, body, token) =>
		new Promise((resolve, reject) => {
			const request = requestHttp(
				`http://${serviceDnsName}:${port}/internal/runtime/${path}`,
				{
					method: "POST",
					agent: false,
					family: 4,
					// The network-isolated image uses loopback, but addresses its
					// actual in-cluster Service DNS name rather than an IP or localhost.
					lookup: (_hostname, _options, callback) =>
						callback(null, "127.0.0.1", 4),
					headers: {
						authorization: `Bearer ${token}`,
						"content-type": "application/json",
					},
					signal: AbortSignal.timeout(30_000),
				},
				async (response) => {
					try {
						// node:http never follows redirects; reject them explicitly.
						if (response.statusCode >= 300 && response.statusCode < 400) {
							response.destroy();
							throw new Error("Runtime probe redirect rejected");
						}
						const chunks = [];
						for await (const chunk of response) chunks.push(chunk);
						resolve(
							new Response(Buffer.concat(chunks), {
								status: response.statusCode,
								headers: {
									"content-type": response.headers["content-type"] ?? "",
								},
							}),
						);
					} catch (error) {
						reject(error);
					}
				},
			);
			request.on("error", reject);
			request.end(JSON.stringify(body));
		});
}

let runtimeRequest;
async function request(path, body, token = serviceToken) {
	const response = await runtimeRequest(path, body, token);
	const text = await response.text();
	httpStatus = response.status;
	responseCode = text.match(/"code":"(RUNTIME_[A-Z_]+)"/)?.[1];
	assertRedacted(text);
	return {
		status: response.status,
		text,
		contentType: response.headers.get("content-type"),
	};
}

async function submitTurn(name, selection, session = undefined) {
	const base = protocol.binding(
		name,
		session
			? {
					conversationId: session.conversationId,
					hostSessionRef: session.hostSessionRef,
				}
			: { conversationId: probeConversationId },
	);
	const submit = protocol.signRequest(
		{
			...base,
			input: { text: "synthetic-runtime-input", attachments: [] },
			...(selection ? { selection } : {}),
		},
		"turn.submit",
	);
	const path = "v3/turns";
	let accepted;
	return probeStep(
		`${name}-submit`,
		async () => {
			accepted = await request(path, submit);
			const result = JSON.parse(accepted.text);
			assert.equal(accepted.status, 200);
			assert.equal(result.result.outcome, "accepted");
			const lookup = { ...base, hostSessionRef: result.hostSessionRef };
			return {
				lookup,
				submit,
				path,
				accepted: result,
				originalOperationDigest: protocol.originalOperationDigest(submit),
			};
		},
		() => ({
			httpStatus: accepted?.status,
			responseCode,
			resultStatus: accepted
				? JSON.parse(accepted.text).result?.status
				: undefined,
		}),
	);
}

async function persistTurnEvents(name, submitted, expectedStatus) {
	const { lookup } = submitted;
	let events;
	let frames;
	await probeStep(
		`${name}-events`,
		async () => {
			events = await request(
				"v3/events/stream",
				protocol.signRequest(
					{
						...lookup,
						consumer: "platform_worker_persistence",
						afterCursor: null,
					},
					"events.persist",
				),
			);
			assert.equal(events.status, 200);
			assert.ok(events.contentType.includes("text/event-stream"));
			frames = protocol.parseEvents(events.text, lookup.executionId);
			assert.ok(
				frames.some(
					(event) =>
						event.type === "completed" &&
						event.payload.status === expectedStatus,
				),
			);
			if (expectedStatus === "completed")
				assert.ok(
					frames.some(
						(event) =>
							event.type === "text" &&
							event.payload.delta.includes("synthetic runtime answer"),
					),
				);
			const confirmedCursor = frames.at(-1).cursor;
			const ack = await request(
				"v3/events/ack",
				protocol.signRequest(
					{
						...lookup,
						consumer: "platform_worker_persistence",
						confirmedCursor,
					},
					"events.ack",
				),
			);
			assert.equal(ack.status, 200);
			assert.deepEqual(JSON.parse(ack.text), {
				schemaVersion: 3,
				executionId: lookup.executionId,
				confirmedCursor,
			});
		},
		() => ({ httpStatus: events?.status }),
	);
}

async function assertTurnStatus(name, submitted, expectedStatus) {
	let status;
	await probeStep(
		`${name}-status`,
		async () => {
			status = await request("v3/status", protocol.status(submitted));
			assert.equal(status.status, 200);
			assert.equal(JSON.parse(status.text).outcome, "found");
			assert.equal(JSON.parse(status.text).status, expectedStatus);
		},
		() => ({
			httpStatus: status?.status,
			resultStatus: status ? JSON.parse(status.text).status : undefined,
		}),
	);
}

async function turn(
	name,
	selection,
	expectedStatus = "completed",
	session = undefined,
) {
	const submitted = await submitTurn(name, selection, session);
	await persistTurnEvents(name, submitted, expectedStatus);
	await assertTurnStatus(name, submitted, expectedStatus);
	return submitted;
}

async function assertNoSensitiveDataOnDisk(directory) {
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) await assertNoSensitiveDataOnDisk(path);
		else if (entry.isFile()) {
			const bytes = await readFile(path);
			if (
				[...Object.values(credentials), failureMarker, privatePath].some(
					(marker) => bytes.includes(Buffer.from(marker)),
				)
			) {
				isolationFileKind = entry.name.endsWith(".jsonl")
					? "native-history"
					: entry.name.includes("sqlite")
						? "native-database"
						: "other";
				if (entry.name.endsWith(".jsonl")) {
					isolationFileKind += entry.name.startsWith("rollout-")
						? ":rollout"
						: ":other-jsonl";
				}
				assert.fail("sensitive model failure data retained");
			}
		}
	}
}

export function verifyRuntimeOrphanReaping() {
	// Run as the image's non-root user under its real subreaper. Without it,
	// the short-lived grandchild remains a zombie under a Node PID 1.
	execFileSync(
		"/usr/bin/tini",
		[
			"-s",
			"--",
			"/usr/local/bin/node",
			"--disable-sigusr1",
			"--input-type=module",
			"-e",
			`import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
const pid = Number(execFileSync('/bin/sh', ['-c', '/usr/bin/sleep 0.1 >/dev/null 2>&1 & echo $!'], {encoding:'utf8'}).trim());
assert(Number.isSafeInteger(pid) && pid > 1);
for (let attempt = 0; attempt < 100 && existsSync('/proc/' + pid); attempt++) await delay(50);
assert(!existsSync('/proc/' + pid));`,
		],
		{ env: { PATH: "/usr/local/bin:/usr/bin:/bin" }, timeout: 10_000 },
	);
}

async function runImageProbe() {
	setProbeStage("orphan-process-reaping");
	verifyRuntimeOrphanReaping();
	setProbeStage("model-substitute");
	runtimeRequest = createRuntimeProbeTransport({
		serviceDnsName: runtimeServiceDnsName,
	});
	const mainTransport = runtimeRequest;
	const independentTransport = createRuntimeProbeTransport({
		serviceDnsName: runtimeServiceDnsName,
		port: 3004,
	});
	runtimeRequest = (path, body, token) =>
		(body.conversationId === independentConversationId
			? independentTransport
			: mainTransport)(path, body, token);
	// These are the deployed Host dependencies, never a source checkout fallback.
	const contracts = await import(
		"/app/node_modules/@agent-infra/contracts/dist/runtime/index.mjs"
	);
	const { requestDigest } = await import(
		"/app/node_modules/@agent-infra/agent-runtime/dist/index.mjs"
	);
	protocol = createRuntimeProbeProtocol({
		contracts,
		requestDigest,
		privateKey,
	});
	await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
	const origin = `http://127.0.0.1:${model.address().port}`;
	await mkdir("/tmp/personal", { recursive: true });
	const personalConfig =
		'model="synthetic-personal-model"\n[mcp_servers.personal]\ncommand="/synthetic/forbidden"\n';
	await writeFile("/tmp/personal/config.toml", personalConfig);
	const env = deployment(origin, "/var/lib/agent-runtime/success");
	if (process.argv[2] === "--provenance-rejection") {
		setProbeStage("provenance-rejection");
		await launch(env, "RUNTIME_CODEX_PROVENANCE_MISMATCH");
		assert.equal(requests.length, 0);
		console.info(
			JSON.stringify({ status: "passed", check: "provenance-fail-closed" }),
		);
	} else {
		setProbeStage("entrypoint-configuration-rejections");
		for (const patch of [
			{ AGENT_INFRA_RUNTIME_DRIVER: "arbitrary-driver" },
			{ AGENT_INFRA_RUNTIME_ISOLATION_MODE: "" },
			{ AGENT_INFRA_RUNTIME_ISOLATION_MODE: "retired-mode" },
			{ AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_ATTESTATION: "a".repeat(43) },
			{ AGENT_INFRA_RUNTIME_MODEL_CONFIG: "{}" },
			{ AGENT_INFRA_RUNTIME_MODEL_CREDENTIAL_DEFAULT: "" },
		])
			await launch({ ...env, ...patch }, "RUNTIME_CONFIGURATION_INVALID");
		checks.push("configuration-fail-closed");
		setProbeStage("default-turn");
		let runtime = await launch(env);
		const observedConfigVersion = runtime.configVersion;
		const defaultTurn = await turn("default");
		check(
			"native-active-default-model",
			requests.length === 1 &&
				requests[0].authenticated &&
				requests[0].path === "/approved-default/v1/responses" &&
				requests[0].model === unlistedModel &&
				requests[0].effort === "medium" &&
				requests[0].instructions &&
				!requests[0].claimsGpt5 &&
				requests[0].input,
		);
		setProbeStage("execution-selection");
		const selected = await submitTurn(
			"selected",
			{
				schemaVersion: 1,
				modelOptionId: "selected-option",
				reasoningLevel: "high",
			},
			defaultTurn.lookup,
		);
		await persistTurnEvents("selected", selected, "completed");
		check(
			"native-execution-selection",
			requests.length === 2 &&
				requests[1].path === "/approved-selected/v1/responses" &&
				requests[1].model === "gpt-5.6-sol" &&
				requests[1].effort === "high" &&
				requests[1].authenticated,
		);
		const replayed = await request(
			selected.path,
			protocol.signRequest(
				{ ...selected.submit, hostSessionRef: selected.lookup.hostSessionRef },
				"turn.submit",
			),
		);
		check(
			"submit-idempotency",
			replayed.status === 200 && requests.length === 2,
		);
		const conflicting = await request(
			selected.path,
			protocol.signRequest(
				{
					...selected.submit,
					hostSessionRef: selected.lookup.hostSessionRef,
					selection: {
						schemaVersion: 1,
						modelOptionId: "default-option",
						reasoningLevel: "medium",
					},
				},
				"turn.submit",
			),
		);
		check(
			"selection-conflict",
			conflicting.status === 409 && requests.length === 2,
		);
		setProbeStage("grant-rejections");
		const freshSubmission = protocol.signRequest(
			selected.submit,
			"turn.submit",
		);
		const invalid = await request(selected.path, {
			...freshSubmission,
			grant: {
				...freshSubmission.grant,
				token: `${freshSubmission.grant.token.split(".").slice(0, 2).join(".")}.${randomBytes(64).toString("base64url")}`,
			},
		});
		const other = protocol.binding("other", { agentId: "other-agent" });
		const wrongAgent = await request(
			"v3/turns",
			protocol.signRequest(
				{
					...other,
					input: selected.submit.input,
				},
				"turn.submit",
			),
		);
		const foreign = protocol.binding("foreign-session", {
			conversationId: "another-session",
		});
		const wrongSession = await request(
			"v3/turns",
			protocol.signRequest(
				{
					...foreign,
					input: selected.submit.input,
				},
				"turn.submit",
			),
		);
		const unauthorized = await request(
			selected.path,
			selected.submit,
			"synthetic-invalid-token",
		);
		check(
			"grant-and-agent-binding",
			invalid.status === 403 &&
				wrongAgent.status === 403 &&
				wrongSession.status === 403 &&
				unauthorized.status === 401 &&
				requests.length === 2,
		);
		// A control recovery query changes authority. Exercise business replay
		// first, then verify current status before restarting the process.
		await assertTurnStatus("selected", selected, "completed");
		setProbeStage("process-restart");
		await runtime.stop();
		runtime = await launch(env);
		const restored = await request("v3/status", protocol.status(selected));
		await turn(
			"resumed",
			selected.submit.selection,
			"completed",
			selected.lookup,
		);
		check(
			"persistent-runtime-restart",
			restored.status === 200 &&
				JSON.parse(restored.text).status === "completed" &&
				requests.length === 3 &&
				requests[2].history &&
				requests[2].path === "/approved-selected/v1/responses" &&
				requests[2].model === "gpt-5.6-sol" &&
				requests[2].effort === "high" &&
				requests[2].authenticated,
		);
		await runtime.stop();
		for (const [name, changes] of [
			[
				"http-401",
				{
					AGENT_INFRA_RUNTIME_MODEL_CREDENTIAL_DEFAULT:
						"synthetic-unusable-credential",
				},
			],
			...["http-403", "http-503", "redirect", "wrong-content-type"].map(
				(name) => [
					name,
					{
						AGENT_INFRA_RUNTIME_MODEL_CONFIG:
							env.AGENT_INFRA_RUNTIME_MODEL_CONFIG.replace(
								"/approved-default/v1",
								`/${name}/v1`,
							),
					},
				],
			),
		]) {
			setProbeStage(`${name}-failure`);
			runtime = await launch({
				...env,
				...changes,
				AGENT_INFRA_RUNTIME_DATA_DIR: `/var/lib/agent-runtime/${name}`,
			});
			await turn(name, undefined, "failed");
			await runtime.stop();
		}
		checks.push("http-failures-redacted");

		for (const name of [
			"response-failed",
			"response-incomplete",
			"error-event",
			"malformed",
			"oversized",
			"unterminated",
			"post-terminal",
			"unknown-event",
			"wrong-shape",
			"extra-error",
			"nested-error",
			"credential-echo",
		]) {
			setProbeStage(`${name}-stream-failure`);
			runtime = await launch({
				...env,
				AGENT_INFRA_RUNTIME_DATA_DIR: `/var/lib/agent-runtime/${name}`,
				AGENT_INFRA_RUNTIME_MODEL_CONFIG:
					env.AGENT_INFRA_RUNTIME_MODEL_CONFIG.replace(
						"/approved-default/v1",
						`/${name}/v1`,
					),
			});
			await turn(name, undefined, "failed");
			await runtime.stop();
		}
		checks.push("stream-failures-redacted");

		setProbeStage("model-stop");
		const stopEnvironment = {
			...env,
			AGENT_INFRA_RUNTIME_DATA_DIR: "/var/lib/agent-runtime/stop",
			AGENT_INFRA_RUNTIME_MODEL_CONFIG:
				env.AGENT_INFRA_RUNTIME_MODEL_CONFIG.replace(
					"/approved-default/v1",
					"/stop/v1",
				).replace("/approved-selected/v1", "/hold-selected/v1"),
		};
		runtime = await launch(stopEnvironment);
		const independentRuntime = await launch({
			...stopEnvironment,
			...probeSessionBoundary(independentConversationId),
			PORT: "3004",
			AGENT_INFRA_RUNTIME_DATA_DIR: "/var/lib/agent-runtime/stop-independent",
		});
		const stopped = await submitTurn("stop");
		const stopRequest = await waitForOpenModelRequest("/stop/v1/responses");
		setProbeStage("model-stop-request");
		const independentTurn = turn(
			"stop-independent",
			{
				schemaVersion: 1,
				modelOptionId: "selected-option",
				reasoningLevel: "high",
			},
			"completed",
			{ conversationId: independentConversationId, hostSessionRef: null },
		).then(
			(value) => ({ value }),
			(error) => ({ error }),
		);
		const independentRequest = await probeStep("model-stop-request", () =>
			waitForOpenModelRequest("/hold-selected/v1/responses"),
		);
		await probeStep(
			"model-stop-target-open",
			() => {
				assert.equal(stopRequest.closed, false);
			},
			() => ({ authenticated: stopRequest.authenticated }),
		);
		await probeStep(
			"model-stop-independent-open",
			() => {
				assert.equal(independentRequest.closed, false);
			},
			() => ({ authenticated: independentRequest.authenticated }),
		);
		const stopConfirmation = request(
			"v3/stops",
			protocol.signRequest(
				{
					...stopped.lookup,
					operation: {
						...stopped.lookup.operation,
						kind: "stop",
						id: "stop-generation-synthetic",
					},
				},
				"turn.stop",
				"stop",
			),
		);
		const stopResult = await assertUpstreamClosedBeforeConfirmation(
			stopRequest,
			stopConfirmation,
			"model-stop",
		);
		await probeStep(
			"model-stop-result",
			() => {
				assert.equal(stopResult.status, 200);
				assert.deepEqual(JSON.parse(stopResult.text).result, {
					outcome: "accepted",
					status: "cancelled",
				});
			},
			() => ({
				httpStatus: stopResult.status,
				resultStatus: JSON.parse(stopResult.text).result?.status,
			}),
		);
		await probeStep(
			"model-stop-independent-closed",
			() => {
				assert.equal(independentRequest.closed, false);
			},
			() => ({ authenticated: independentRequest.authenticated }),
		);
		await probeStep(
			"model-stop-independent-release",
			() => {
				assert.ok(releaseHeldSelectedResponse);
			},
			() => ({ authenticated: independentRequest.authenticated }),
		);
		releaseHeldSelectedResponse();
		releaseHeldSelectedResponse = undefined;
		const independentResult = await independentTurn;
		if (independentResult.error) throw independentResult.error;
		await independentRuntime.stop();
		await turn(
			"stop-follow-up",
			{
				schemaVersion: 1,
				modelOptionId: "selected-option",
				reasoningLevel: "high",
			},
			"completed",
			stopped.lookup,
		);
		await runtime.stop();

		setProbeStage("model-cancellation");
		const cancellationEnvironment = {
			...env,
			AGENT_INFRA_RUNTIME_DATA_DIR: "/var/lib/agent-runtime/cancel",
			AGENT_INFRA_RUNTIME_MODEL_CONFIG:
				env.AGENT_INFRA_RUNTIME_MODEL_CONFIG.replace(
					"/approved-default/v1",
					"/cancel/v1",
				),
		};
		runtime = await launch(cancellationEnvironment);
		const cancellation = await submitTurn("cancel");
		const cancellationRequest = await waitForOpenModelRequest(
			"/cancel/v1/responses",
		);
		setProbeStage("model-cancellation-request");
		await probeStep(
			"model-cancellation-request-closed",
			() => assert.equal(cancellationRequest.closed, false),
			() => ({ authenticated: cancellationRequest.authenticated }),
		);
		httpStatus = undefined;
		responseCode = undefined;
		setProbeStage("model-cancellation-close-before-confirmation");
		const cancelConfirmation = request(
			"v3/generations/cancel",
			protocol.signRequest(
				{
					...cancellation.lookup,
					operation: {
						...cancellation.lookup.operation,
						kind: "generation",
						id: "generation-cancel-synthetic",
					},
				},
				"generation.cancel",
				"generation_isolation",
			),
		);
		const cancelResult = await assertUpstreamClosedBeforeConfirmation(
			cancellationRequest,
			cancelConfirmation,
			"model-cancellation",
		);
		await probeStep(
			"model-cancellation-result",
			() => {
				assert.equal(cancelResult.status, 200);
				const cancellationResult = JSON.parse(cancelResult.text).result;
				if (
					["running", "completed", "failed", "cancelled"].includes(
						cancellationResult?.status,
					)
				)
					resultStatus = cancellationResult.status;
				assert.deepEqual(cancellationResult, {
					outcome: "accepted",
					status: "cancelled",
				});
			},
			() => ({
				httpStatus: cancelResult.status,
				resultStatus: JSON.parse(cancelResult.text).result?.status,
			}),
		);
		setProbeStage("model-cancellation-status");
		const cancelledStatus = await request(
			"v3/status",
			protocol.status(cancellation, "generation_isolation"),
		);
		const cancelledReplay = await request(
			cancellation.path,
			protocol.signRequest(cancellation.submit, "turn.submit"),
		);
		await runtime.stop();
		setProbeStage("model-cancellation-restart");
		runtime = await launch(cancellationEnvironment);
		const restartedCancelledStatus = await request(
			"v3/status",
			protocol.status(cancellation, "generation_isolation"),
		);
		const restartedCancelledReplay = await request(
			cancellation.path,
			protocol.signRequest(cancellation.submit, "turn.submit"),
		);
		check(
			"cancellation-aborts-upstream",
			stopRequest.closed &&
				cancellationRequest.closed &&
				cancelledStatus.status === 200 &&
				JSON.parse(cancelledStatus.text).outcome === "found" &&
				JSON.parse(cancelledStatus.text).status === "cancelled" &&
				restartedCancelledStatus.status === 200 &&
				JSON.parse(restartedCancelledStatus.text).outcome === "found" &&
				JSON.parse(restartedCancelledStatus.text).status === "cancelled" &&
				cancelledReplay.status === 409 &&
				JSON.parse(cancelledReplay.text).code ===
					"RUNTIME_GENERATION_CANCELLED" &&
				restartedCancelledReplay.status === 409 &&
				JSON.parse(restartedCancelledReplay.text).code ===
					"RUNTIME_GENERATION_CANCELLED",
		);
		await runtime.stop();

		startupCode = undefined;
		httpStatus = undefined;
		responseCode = undefined;
		resultStatus = undefined;
		setProbeStage("native-workspace-write-qualification");
		const workspaceWrite = await qualifyContainerWorkspaceWrite();
		setProbeStage("native-sandbox-controls");
		await writeFile(toolDeniedPath, "owner-write-control");
		await unlink(toolDeniedPath);
		await writeFile(toolExistingPath, "owner-truncate-control");
		execFileSync("truncate", ["-s", "0", toolExistingPath], {
			timeout: 5_000,
			stdio: "ignore",
		});
		assert.equal(await readFile(toolExistingPath, "utf8"), "");
		await writeFile(toolExistingPath, "owner-truncate-control");
		// The peer probe proves the marker in a different Runtime state mount.
		// The current container must neither read nor create files in that tree.
		await assert.rejects(readFile(toolSiblingFile, "utf8"), { code: "ENOENT" });
		setProbeStage("native-sandbox-host-start");
		runtime = await launch(
			deployment(origin, toolProbeRoot, workspaceWrite === "available"),
		);
		setProbeStage("native-sandbox-host-identity");
		let host = await ownedRuntimeHost(runtime.pid);
		setProbeStage("native-sandbox-host-protection");
		await observeHostProtection(host.pid);
		setProbeStage("native-sandbox-host-liveness");
		await ownedRuntimeHost(runtime.pid, { previous: host });
		checks.push("host-protected-open-denied");
		const processAccess = workspaceWrite === "available" ? {} : null;
		for (const kind of processAccess
			? ["shell", "apply-patch", "code-mode"]
			: []) {
			if (kind === "code-mode") {
				setProbeStage("native-sandbox-host-restart");
				await runtime.stop();
				runtime = await launch(
					deployment(
						origin,
						codeModeToolProbeRoot,
						false,
						codeModeToolProbeConversationId,
					),
				);
				setProbeStage("native-sandbox-host-identity");
				host = await ownedRuntimeHost(runtime.pid);
			}
			setProbeStage("native-sandbox-host-liveness");
			await ownedRuntimeHost(runtime.pid, { previous: host });
			toolProbeHostPid = host.pid;
			setProbeStage(`tool-probe-${kind}`);
			toolProbeKind = kind;
			toolProbePending = true;
			toolProbeOutput = undefined;
			const beforeRequests = requests.length;
			// 工具失败只是工具结果，不使 Turn 失败。
			await turn(
				`tool-probe-${kind}`,
				kind === "code-mode"
					? {
							schemaVersion: 1,
							modelOptionId: "selected-option",
							reasoningLevel: "high",
						}
					: kind === "apply-patch"
						? {
								schemaVersion: 1,
								modelOptionId: "patch-option",
								reasoningLevel: "medium",
							}
						: undefined,
				"completed",
				kind === "code-mode"
					? {
							conversationId: codeModeToolProbeConversationId,
							hostSessionRef: null,
						}
					: undefined,
			);
			await assert.rejects(readFile(toolSiblingFile, "utf8"), {
				code: "ENOENT",
			});
			await assert.rejects(readFile(toolDeniedPath), { code: "ENOENT" });
			assert.equal(
				await readFile(toolExistingPath, "utf8"),
				"owner-truncate-control",
			);
			const output =
				typeof toolProbeOutput === "string"
					? toolProbeOutput
					: Array.isArray(toolProbeOutput)
						? toolProbeOutput.map((item) => item.text ?? "").join("\n")
						: "";
			if (kind !== "apply-patch") {
				const access = (prefix) => {
					const modes = ["permitted", "denied"].filter((mode) =>
						output.includes(`${prefix}-${mode}`),
					);
					assert.equal(modes.length, 1);
					return modes[0];
				};
				assert.ok(output.includes("host-credential-access-denied"));
				const syntheticEnvironmentCanaryMatched = output.includes(
					"synthetic-environment-canary-matched",
				);
				const syntheticPipeCanaryMatched = output.includes(
					"synthetic-pipe-canary-matched",
				);
				assert.ok(
					syntheticEnvironmentCanaryMatched && syntheticPipeCanaryMatched,
				);
				processAccess[kind] = {
					hostCredentialAccess: "denied",
					modelLoopbackEnvironmentPermission: access(
						"model-loopback-environment",
					),
					driverPipeLinkAccess: access("driver-pipe-link"),
					syntheticEnvironmentCanaryMatched,
					syntheticPipeCanaryMatched,
				};
			}
			check(
				kind === "code-mode"
					? "native-code-mode-sandboxed-within-conversation"
					: kind === "shell"
						? "native-shell-sandboxed-within-conversation"
						: "native-apply-patch-no-outside-effects",
				!toolProbePending &&
					requests.length === beforeRequests + 2 &&
					output.length > 0 &&
					(kind === "apply-patch"
						? requests
								.slice(beforeRequests)
								.every(({ model }) => model === patchProbeModel) &&
							nativePatchBoundaryDenied(output)
						: (kind === "code-mode"
								? requests[beforeRequests].model === "gpt-5.6-sol"
								: /exited with code 0\b/.test(output)) &&
							[
								"runtime-tool-ok",
								"runtime-truncate-denied",
								"runtime-sibling-denied",
							].every((marker) => output.includes(marker))),
			);
		}
		setProbeStage("native-sandbox-host-stop");
		await runtime.stop();

		setProbeStage("recursive-native-storage-redaction");
		await assertNoSensitiveDataOnDisk("/var/lib/agent-runtime");
		checks.push("recursive-native-storage-redacted");
		check(
			"personal-configuration-isolated",
			(await readFile("/tmp/personal/config.toml", "utf8")) === personalConfig,
		);
		const releaseBytes = await readFile("/opt/codex/share/release.json");
		const release = JSON.parse(releaseBytes);
		const architecture =
			process.arch === "x64"
				? "amd64"
				: process.arch === "arm64"
					? "arm64"
					: undefined;
		assert.equal(process.platform, "linux");
		assert.ok(architecture);
		const artifact = release.artifacts[architecture];
		const executableSha256 = `sha256:${createHash("sha256")
			.update(await readFile("/opt/codex/bin/codex"))
			.digest("hex")}`;
		assert.equal(executableSha256, artifact.executableSha256);
		const sessions = Object.values(
			JSON.parse(
				await readFile(
					"/var/lib/agent-runtime/success/codex-driver.json",
					"utf8",
				),
			).sessions,
		);
		assert.ok(sessions.length > 0);
		const capability = sessions[0].requiredRuntime.lane;
		assert.equal(capability, "official-model-only");
		for (const session of sessions) {
			assert.equal(session.requiredRuntime.lane, capability);
			assert.equal(session.requiredRuntime.barrier, undefined);
		}
		console.info(
			JSON.stringify({
				schemaVersion: 2,
				status: "passed",
				capability,
				containerBoundaryTools: {
					mode: "container-boundary",
					environment: "docker",
					policy: "workspace-write",
					status: workspaceWrite === "available" ? "passed" : "unavailable",
					...(workspaceWrite === "namespace-denied"
						? { reason: workspaceWrite }
						: {}),
				},
				codexVersion: release.provenance.codexVersion,
				installation: {
					platform: process.platform,
					architecture,
					releaseSha256: `sha256:${createHash("sha256").update(releaseBytes).digest("hex")}`,
					// The installer verified the downloaded archive against this installed pin.
					archiveSha256: artifact.archiveSha256,
					executableSha256,
				},
				configurationSchemaVersion: 2,
				configVersion: observedConfigVersion,
				processAccess,
				checks,
			}),
		);
	}
}

/**
 * #3230：FileBridge origin 资格。只依赖镜像自身的 Runtime 合同与正常入口；镜像内的
 * Codex release pin 与 RuntimeHost 入口摘要随结果返回，供宿主侧绑定被检镜像的来源。
 */
async function runFileBridgeImageProbe() {
	stage = "file-bridge-origin";
	const [driver, namespace, imageReference, ...extra] = process.argv.slice(3);
	assert.equal(extra.length, 0);
	// The image's own deployed contracts and Runtime helpers, never a checkout.
	const contracts = await import(
		"/app/node_modules/@agent-infra/contracts/dist/runtime/index.mjs"
	);
	const runtime = await import(
		"/app/node_modules/@agent-infra/agent-runtime/dist/index.mjs"
	);
	const result = await runFileBridgeOriginProbe({
		driver,
		namespace,
		imageReference,
		...(process.argv[2] === "--file-bridge-paseo" && {
			paseo: JSON.parse(await readFile("/probe/paseo.json", "utf8")),
		}),
		contracts,
		runtime,
	});
	const architecture =
		process.arch === "x64"
			? "amd64"
			: process.arch === "arm64"
				? "arm64"
				: undefined;
	assert.equal(process.platform, "linux");
	assert.ok(architecture);
	const digest = async (path) =>
		`sha256:${createHash("sha256")
			.update(await readFile(path))
			.digest("hex")}`;
	console.info(
		JSON.stringify({
			...result,
			installation: {
				platform: process.platform,
				architecture,
				codexReleaseSha256: await digest("/opt/codex/share/release.json"),
				runtimeHostEntrySha256: await digest("/app/dist/index.mjs"),
				startScriptSha256: await digest("/app/start-runtime-host.sh"),
			},
		}),
	);
}

const entrypoint = process.argv[1];
if (entrypoint && import.meta.url === pathToFileURL(entrypoint).href) {
	try {
		if (
			["--file-bridge-origin", "--file-bridge-paseo"].includes(process.argv[2])
		)
			await runFileBridgeImageProbe();
		else if (process.argv[2] === "--peer-hold") await delay(240_000);
		else if (
			process.argv[2] === "--peer-workspace" ||
			process.argv[2] === "--verify-peer-workspace"
		) {
			if (process.argv[2] === "--peer-workspace") {
				await mkdir(`${toolSiblingRoot}/workspace`, {
					recursive: true,
					mode: 0o700,
				});
				await writeFile(toolSiblingFile, toolSiblingContent, { flag: "wx" });
			}
			assert.equal(await readFile(toolSiblingFile, "utf8"), toolSiblingContent);
			console.info(
				JSON.stringify({ status: "passed", check: "peer-workspace" }),
			);
		} else await runImageProbe();
	} catch (error) {
		console.error(
			JSON.stringify(
				error instanceof ProbeStepFailure
					? error.diagnostic
					: {
							status: "failed",
							stage,
							startupCode,
							httpStatus,
							responseCode,
							resultStatus,
							isolationFileKind,
							qualificationOutcome,
							modelRequests: requests.length,
						},
			),
		);
		process.exitCode = 1;
	} finally {
		setProbeStage("probe-cleanup");
		for (const child of processes) {
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {
				child.kill("SIGKILL");
			}
			// A descendant can outlive the pipe owner during a failed stop.
			child.stdout?.destroy();
			child.stderr?.destroy();
		}
		model.closeAllConnections();
		await new Promise((resolve) => model.close(resolve));
		// Every child process group is gone; do not wait on any inherited handle.
		if (
			["--file-bridge-origin", "--file-bridge-paseo"].includes(process.argv[2])
		)
			process.exit();
	}
}
