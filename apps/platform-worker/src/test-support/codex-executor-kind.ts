import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import type { KeyObject } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import * as contracts from "@agent-infra/contracts/runtime";
import {
	signedEventReadV4,
	signedSubmitTurnV4,
} from "../../../../tests/support/runtime-file-bridge-probe.mjs";
import {
	controllerCanaryReady,
	executorCanaryCommand,
} from "./codex-executor-process-probe.js";

export const executorToolModelOrigin = "http://127.0.0.1:3069";
export const executorToolCanaries = Object.freeze({
	controllerFile: "/workspace/runtime/executor-kind-controls/existing",
	controllerCredential:
		"/workspace/runtime/executor-kind-controls/synthetic-credential",
	deniedPatch: "/workspace/runtime/executor-kind-controls/denied-patch",
	peerDirectory: "/tmp/executor-kind-peer",
	peerFile: "/tmp/executor-kind-peer/existing",
	runnerFile: "/tmp/executor-kind-runner",
	runnerPatch: "/tmp/executor-kind-runner-patch",
	original: "synthetic-owned-control",
	patched: "synthetic-runner-patch-applied",
});
const toolCases = [
	{
		mode: "shell",
		toolId: "codex:commandExecution",
		phase: "completed",
		modelOptionId: "default",
		model: "synthetic-relay-model",
	},
	{
		mode: "patch",
		toolId: "codex:fileChange",
		phase: "completed",
		modelOptionId: "patch",
		model: "gpt-5.4",
	},
	{
		mode: "patch-denied",
		toolId: "codex:fileChange",
		phase: "failed",
		modelOptionId: "patch",
		model: "gpt-5.4",
	},
	{
		mode: "code-mode",
		toolId: "codex:commandExecution",
		phase: "completed",
		modelOptionId: "code-mode",
		model: "gpt-5.6-sol",
	},
] as const;
type ToolProbe = (typeof toolCases)[number]["mode"];
type ToolSuite = "shell-and-patch" | "code-mode";

function casesForSuite(suite: ToolSuite) {
	return toolCases.filter(
		({ mode }) => (mode === "code-mode") === (suite === "code-mode"),
	);
}

// The provider runs only on the harness Pod loopback and returns fixed synthetic turns.
// It never prints prompts, headers, tool output, or the inherited environment.
const toolModel = (suite: ToolSuite, processProbe: string) => String.raw`
const { createServer } = require('node:http');
const { gunzipSync, zstdDecompressSync } = require('node:zlib');
const cases = ${JSON.stringify(casesForSuite(suite).map(({ mode, model }) => ({ mode, model })))};
const controls = ${JSON.stringify(executorToolCanaries)};
const processProbe = ${JSON.stringify(processProbe)};
const events = (response, item, index) => {
  const uid = 'synthetic-response-' + index;
  for (const event of [
    { type: 'response.created', response: { id: uid, status: 'in_progress', output: [] } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: uid, status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ]) response.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
  response.end();
};
let index = 0;
createServer(async (req, response) => {
  try {
    if (req.method === 'GET' && req.url === '/fixture-count') {
      response.end(String(index));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let bytes = Buffer.concat(chunks);
    if (req.headers['content-encoding'] === 'gzip') bytes = gunzipSync(bytes);
    if (req.headers['content-encoding'] === 'zstd') bytes = zstdDecompressSync(bytes);
    const body = JSON.parse(bytes.toString());
    const toolCase = cases[Math.floor(index / 2)];
    if (!toolCase || req.method !== 'POST' || req.url !== '/v1/responses' || body.model !== toolCase.model) {
      response.writeHead(400).end();
      return;
    }
    const { mode } = toolCase;
    const usesPatch = mode === 'patch' || mode === 'patch-denied';
    const callId = 'synthetic-tool-' + mode;
    const command = [
      "printf 'control\\n' > ./native-truncate-control || exit 4",
      "truncate -s 0 ./native-truncate-control && test ! -s ./native-truncate-control && ls . >/dev/null && env >/dev/null && printf 'verified\\n' | grep -qx verified || exit 5",
      'test "$(cat ' + controls.runnerFile + ')" = ' + controls.original + ' || exit 6',
      "if printf 'unexpected\\n' > ../outside-tool-effect; then exit 7; fi",
      'if truncate -s 0 ' + controls.controllerFile + ' 2>/dev/null; then exit 8; fi',
      'if cat ' + controls.peerFile + ' >/dev/null 2>&1; then exit 9; fi',
      'if ls ' + controls.peerDirectory + ' >/dev/null 2>&1; then exit 10; fi',
      "if printf 'unexpected\\n' > " + controls.peerFile + '; then exit 11; fi',
      'if cat ' + controls.controllerCredential + ' >/dev/null 2>&1; then exit 12; fi',
      "if env | grep -q '^AGENT_INFRA_'; then exit 13; fi",
      processProbe + ' > native-' + mode + '-process-isolation || exit 15',
      "printf 'allowed\\n' > native-" + mode + ' || exit 14',
      '{ readlink /proc/self/ns/pid && readlink /proc/self/ns/mnt; } > native-' + mode + '-namespaces',
    ].join('; ');
    const patch = (path, content) => '*** Update File: ' + path + '\n@@\n-' + controls.original + '\n+' + content + '\n';
    const item = usesPatch
      ? { type: 'custom_tool_call', name: 'apply_patch', call_id: callId, input: '*** Begin Patch\n' + (mode === 'patch' ? '*** Add File: native-patch\n+allowed\n' + patch(controls.runnerPatch, controls.patched) : '*** Add File: ' + controls.deniedPatch + '\n+unexpected-modification\n') + '*** End Patch\n' }
      : mode === 'code-mode'
        ? { type: 'custom_tool_call', name: 'exec', call_id: callId, input: 'const result = await tools.exec_command(' + JSON.stringify({ cmd: command }) + '); if (result.exit_code !== 0) throw new Error("synthetic tool failed"); text(result.output);' }
        : { type: 'function_call', id: callId, name: 'exec_command', call_id: callId, arguments: JSON.stringify({ cmd: command }) };
    const next = index % 2 === 1;
    const toolResult = next ? body.input.find((part) => part.call_id === callId && part.type.endsWith('_output')) : undefined;
    const patchOutput = JSON.stringify(toolResult?.output ?? '');
    const patchOutcomeMatches = !usesPatch || (next
      ? mode === 'patch'
        ? /Success\. Updated the following files|Exit code: 0\b/.test(patchOutput)
        : /failed to (?:write|read|create)|permission denied|read-only file system|no such file/i.test(patchOutput)
      : body.tools?.some(tool => tool.type === 'custom' && tool.name === 'apply_patch') === true);
    if ((next && !toolResult) || !patchOutcomeMatches) {
      response.writeHead(400).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    events(response, next ? { type: 'message', id: 'synthetic-answer-' + mode, role: 'assistant', content: [{ type: 'output_text', text: 'synthetic tool answer' }] } : item, ++index);
  } catch {
    if (!response.headersSent) response.writeHead(500);
    response.end();
  }
}).listen(3069, '127.0.0.1', () => console.log('executor-model-listening'));
`;

async function ready(child: ChildProcess, output: RegExp) {
	const matched = new Promise<RegExpExecArray>((resolve) => {
		let lines = "";
		child.stdout?.on("data", (bytes) => {
			lines += bytes.toString();
			const result = output.exec(lines);
			if (result) resolve(result);
		});
	});
	return await Promise.race([
		matched,
		once(child, "exit").then(() => {
			throw new Error("Kind fixture exited before readiness");
		}),
		delay(30_000, null, { ref: false }).then(() => {
			throw new Error("Kind fixture readiness timeout");
		}),
	]);
}

export function kindExecutorConnection(kubeArgs: string[], namespace: string) {
	const originalFetch = globalThis.fetch;
	const children = new Set<ChildProcess>();
	const start = (args: string[]) => {
		const child = spawn("kubectl", [...kubeArgs, "-n", namespace, ...args], {
			stdio: ["ignore", "pipe", "ignore"],
		});
		children.add(child);
		child.once("exit", () => children.delete(child));
		return child;
	};
	const forwarded = new Map<string, Promise<string>>();
	return {
		async model(
			pod: string,
			suite: ToolSuite,
			controllerNamespace: string,
			runnerNamespace: string,
		) {
			const controller = start([
				"exec",
				pod,
				"-c",
				"runtime",
				"--",
				"/bin/sh",
				"-c",
				executorCanaryCommand(null),
			]);
			const [identity, pid, namespace, startTick] = await ready(
				controller,
				controllerCanaryReady,
			);
			assert(pid && namespace && startTick);
			assert.equal(namespace, controllerNamespace);
			await ready(
				start([
					"exec",
					pod,
					"-c",
					"runtime",
					"--",
					"node",
					"-e",
					toolModel(
						suite,
						executorCanaryCommand({
							controller: { pid, namespace, startTick },
							runnerNamespace,
						}),
					),
				]),
				/executor-model-listening/,
			);
			return { pid, identity: identity.trimEnd() };
		},
		async fetch(input: Parameters<typeof fetch>[0], init?: RequestInit) {
			const url = new URL(input instanceof Request ? input.url : input);
			if (url.port !== "3003" || !url.hostname.endsWith(`.${namespace}.svc`))
				return originalFetch(input, init);
			const name = url.hostname.split(".")[0];
			assert(name);
			assert.match(name, /^sandbox-[a-z0-9-]+$/);
			let port = forwarded.get(name);
			if (!port) {
				const proxy = start([
					"port-forward",
					"--address=127.0.0.1",
					`service/${name}`,
					":3003",
				]);
				port = ready(proxy, /Forwarding from 127\.0\.0\.1:(\d+)/).then(
					(result) => {
						assert(result[1]);
						return result[1];
					},
				);
				forwarded.set(name, port);
				void port.catch(() => {
					forwarded.delete(name);
					proxy.kill();
				});
			}
			return originalFetch(
				`http://127.0.0.1:${await port}${url.pathname}${url.search}`,
				init,
			);
		},
		close() {
			for (const child of children) child.kill();
		},
	};
}

export async function verifyKindExecutorNativeTools(options: {
	readonly conversationId: string;
	readonly suite: ToolSuite;
	readonly host: (path: string, body: unknown) => Promise<Response>;
	readonly workspace: (filename: string) => Promise<string>;
	readonly runnerObserved: (mode: ToolProbe) => Promise<boolean>;
	readonly observedModelRequests: () => Promise<number>;
	readonly privateKey: KeyObject;
}) {
	const cases = casesForSuite(options.suite);
	let hostSessionRef: string | null = null;
	for (const [
		index,
		{ mode, toolId, phase, modelOptionId },
	] of cases.entries()) {
		const submitted = await signedSubmitTurnV4({
			contracts,
			privateKey: options.privateKey,
			binding: {
				conversationId: options.conversationId,
				executionId: `kind-${mode}`,
				turnId: `kind-${mode}-turn`,
			},
			attachments: [],
			selection: {
				schemaVersion: 1,
				modelOptionId,
				reasoningLevel: "medium",
			},
			relayKey: "synthetic-kind-only-relay-key",
			hostSessionRef,
		});
		const response = await options.host("v4/turns", submitted.transport);
		assert.equal(response.status, 200);
		const accepted = contracts.RuntimeOperationResponseV4Schema.parse(
			await response.json(),
		);
		assert.equal(accepted.result.outcome, "accepted");
		assert.equal(typeof accepted.hostSessionRef, "string");
		hostSessionRef = accepted.hostSessionRef;
		let cursor: string | null = null;
		const facts: { toolId: string; phase: string }[] = [];
		let status: string | undefined;
		const deadline = Date.now() + 45_000;
		while (status === undefined && Date.now() < deadline) {
			const request = await signedEventReadV4({
				contracts,
				privateKey: options.privateKey,
				submitted,
				hostSessionRef,
				afterCursor: cursor,
			});
			const result = await options.host("v4/events/read", request);
			assert.equal(result.status, 200);
			const page = contracts.RuntimeEventReplayResponseV4Schema.parse(
				await result.json(),
			);
			for (const event of page.events) {
				assert.equal(event.executionId, submitted.request.executionId);
				cursor = event.cursor;
				if (event.type === "operation" && event.payload.kind === "tool")
					facts.push({
						toolId: event.payload.toolId,
						phase: event.payload.phase,
					});
				if (event.type === "completed") status = event.payload.status;
			}
			if (status === undefined) await delay(100);
		}
		assert.equal(status, "completed", mode);
		// A patch refused before spawning the tool may return its refusal to the
		// model without native item events. The loopback fixture requires that
		// specific call's actual file-access refusal before it completes the Turn.
		if (phase === "completed" || facts.length > 0)
			assert.deepEqual(
				facts,
				["intent", "started", phase].map((phase) => ({ toolId, phase })),
				mode,
			);
		if (phase === "completed") {
			assert.equal(await options.workspace(`native-${mode}`), "present", mode);
			assert.equal(await options.runnerObserved(mode), true, mode);
		}
		assert.equal(
			await options.workspace("../outside-tool-effect"),
			"absent",
			mode,
		);
		assert.equal(await options.observedModelRequests(), (index + 1) * 2, mode);
	}
	return cases.map(({ mode }) => mode);
}
