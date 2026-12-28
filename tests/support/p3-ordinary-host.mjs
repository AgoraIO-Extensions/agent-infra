// The fixture owns the private issuer, clock, upstream and native clients.
// Use the production Host HTTP routes, grant validators, callback, drivers,
// model transports and their own operation journals for the entire Turn.
import assert from "node:assert/strict";
import { createHash, createPublicKey, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	createRuntimeExecutionGrantValidatorV4,
	createRuntimeExecutionGrantVerifierV2,
	FileRuntimeStore,
	RuntimeHost,
} from "../../packages/agent-runtime/dist/index.mjs";
import { reply } from "./p3-ordinary-peer.mjs";

const runtime = new URL("../../packages/agent-runtime/src/", import.meta.url);
const app = new URL("../../apps/agent-runtime-host/src/", import.meta.url);
const client = fileURLToPath(
	new URL("./p3-ordinary-peer.mjs", import.meta.url),
);
const sha = (text) => createHash("sha256").update(text).digest("hex");
const source = (name) => import(new URL(name + ".ts", runtime));
const local = globalThis.fetch;

function installPeers() {
	const roots = [runtime.href, app.href];
	registerHooks({
		resolve(name, context, next) {
			if (
				roots.some((root) => context.parentURL?.startsWith(root)) &&
				name.startsWith("./") &&
				name.endsWith(".js")
			) {
				if (name === "./claude-query.js")
					return { shortCircuit: true, url: import.meta.url };
				const url = new URL(name.slice(0, -3) + ".ts", context.parentURL);
				if (/^\.\/(claude|opencode|pi)-installation\.js$/.test(name))
					url.search = "?client";
				return { shortCircuit: true, url: url.href };
			}
			return next(name, context);
		},
		load(url, context, next) {
			if (!roots.some((root) => url.startsWith(root)))
				return next(url, context);
			const path = new URL(url);
			if (!path.pathname.endsWith(".ts")) return next(url, context);
			if (path.search === "?client") {
				const name = path.pathname.split("/").at(-1).split("-")[0];
				const product = { claude: "Claude", opencode: "OpenCode", pi: "Pi" }[
					name
				];
				path.search = "";
				return {
					format: "module",
					shortCircuit: true,
					source:
						"export * from " +
						JSON.stringify(path.href) +
						";export async function verify" +
						product +
						"Installation(){return {executable:process.execPath}}",
				};
			}
			return {
				shortCircuit: true,
				format: "module",
				source: stripTypeScriptTypes(readFileSync(path, "utf8"), {
					mode: "transform",
				}),
			};
		},
	});
}

// Selected by the ordinary Claude driver in place of the external SDK.
export function claudeQuery(options, message) {
	assert(message && !options.resume);
	const base = { session_id: options.sessionId, parent_tool_use_id: null };
	return {
		async close() {},
		query: (async function* () {
			const text = await reply(
				{
					endpoint: options.env.ANTHROPIC_BASE_URL,
					credential: options.env.ANTHROPIC_AUTH_TOKEN,
				},
				options.model,
				true,
			);
			yield {
				...base,
				type: "stream_event",
				event: {
					type: "content_block_delta",
					delta: { type: "text_delta", text },
				},
			};
			yield {
				...base,
				type: "result",
				subtype: "success",
				is_error: false,
				result: text,
			};
		})(),
	};
}

function messages(model) {
	return [
		{
			type: "message_start",
			message: {
				id: "msg_synthetic",
				type: "message",
				role: "assistant",
				model,
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0 },
			},
		},
		{
			type: "content_block_start",
			index: 0,
			content_block: { type: "text", text: "" },
		},
		{
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: "READY" },
		},
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: { stop_reason: "end_turn", stop_sequence: null },
			usage: { output_tokens: 2 },
		},
		{ type: "message_stop" },
	]
		.map(
			(row) => "event: " + row.type + "\ndata: " + JSON.stringify(row) + "\n\n",
		)
		.join("");
}

function upstream(job, trace, fault) {
	let attempts = 0;
	return (url, options) => {
		const target = new URL(url);
		assert.equal(target.origin, job.approvedRelayOrigin);
		const codex = job.templateId === "codex";
		const body = JSON.parse(options.body);
		assert.equal(body.model, job.modelId);
		assert(target.pathname.endsWith(codex ? "/responses" : "/messages"));
		assert.equal(options.method, "POST");
		attempts++;
		const status =
			fault === "upstream-failed"
				? 503
				: fault === "deny-second" && attempts === 2
					? 403
					: 200;
		trace("upstream", { status });
		if (status !== 200) return new Response(null, { status });
		const stream = codex
			? [
					{ type: "response.output_text.delta", delta: "READY" },
					{
						type: "response.completed",
						response: {
							id: "resp_" + randomUUID(),
							status: "completed",
							usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
						},
					},
				]
					.map((event) => "data: " + JSON.stringify(event) + "\n\n")
					.join("")
			: messages(job.modelId);
		return new Response(stream, {
			headers: { "content-type": "text/event-stream" },
		});
	};
}

async function responses(permit, model, native) {
	const thread_id = native?.threadId ?? randomUUID();
	const turn_id = native?.turnId ?? thread_id;
	let text;
	for (let index = 0; index < 2; index++) {
		assert.equal(new URL(permit.endpoint).hostname, "127.0.0.1");
		const response = await local(permit.endpoint + "/responses", {
			method: "POST",
			redirect: "error",
			headers: {
				authorization: "Bearer " + permit.proxyToken,
				"x-client-request-id": thread_id,
				"x-codex-turn-metadata": JSON.stringify({
					thread_id,
					turn_id,
				}),
			},
			body: JSON.stringify({
				model,
				stream: true,
				reasoning: { effort: "high" },
			}),
		});
		if (native && !response.ok) {
			await response.body?.cancel();
			return;
		}
		assert.equal(response.status, 200);
		const frames = (await response.text())
			.split("\n")
			.filter((line) => line.startsWith("data: "))
			.map((line) => JSON.parse(line.slice(6)));
		assert.equal(frames.at(-1).type, "response.completed");
		text = frames.find(
			(row) => row.type === "response.output_text.delta",
		).delta;
	}
	return text;
}

async function sdkDriver(id, options) {
	const { SessionRuntimeDriver } = await source("session-runtime-driver");
	const profile =
		id === "claude"
			? (await source("claude-paseo")).configurePaseoClaude(options)
			: id === "codex"
				? (await source("paseo-codex-runtime")).configurePaseoCodex({
						...options,
						textOnly: true,
					})
				: id === "pi"
					? await (await source("pi-paseo")).configurePaseoPi(options)
					: await (await source("opencode-paseo")).configurePaseoOpenCode(
							options,
						);
	return SessionRuntimeDriver.open({
		supportsAttachments: true,
		workspaceAttachments: true,
		supportsResultFiles: true,
		sandboxReferences: true,
		...profile,
		paseoCommandDiscovery: true,
		retireSession: async () => {},
		completionStatus: (reason) => (reason === "stop" ? "completed" : "unknown"),
		openSession: async (session) => {
			const close = [];
			let confirmed = false;
			const startup = {
				transport: { async bindCodexModelThread() {} },
				onClose: (fn) => close.push(fn),
				resetModelTurn() {
					confirmed = false;
				},
				clearModelConfirmation() {
					confirmed = false;
				},
				confirmModelTurn() {
					confirmed = true;
				},
				async loseModelStream() {
					await session.markUnknown();
				},
			};
			const prepared = await profile.prepareSession(
				{ ...session, codexThread: id === "codex" ? {} : undefined },
				startup,
			);
			const { permit } = prepared;
			return {
				nativeId: "paseo:" + session.runtimeSessionRef,
				async cancel() {},
				async close() {
					for (const fn of close) await fn();
				},
				async select(model, effort) {
					assert.equal(model, prepared.model);
					assert.equal(effort, "high");
				},
				async prompt() {
					const end =
						id === "codex"
							? prepared
									.nativeOptions(startup.transport)
									.beginModelExecution(session)
							: undefined;
					try {
						const delta =
							id === "codex"
								? await responses(permit, permit.model)
								: await reply(
										{
											endpoint: permit.endpoint,
											credential: permit.proxyToken,
										},
										permit.model,
										id === "claude",
									);
						assert(confirmed);
						await session.update({ type: "text", payload: { delta } });
						return { stopReason: "stop" };
					} finally {
						end?.();
					}
				},
			};
		},
	});
}

// Replace the external app-server only. Acknowledge turn/start before
// sending model requests through the real Native transport and V4 Host.
async function codexPeer(configuration) {
	const { MetadataTransport } = await source("compact-transport.test-support");
	const peer = new MetadataTransport();
	peer.options = configuration;
	peer.modelPages = [configuration.model];
	peer.threadId = randomUUID();
	const { threadId } = peer;
	const turnId = randomUUID();
	const base = peer.send.bind(peer);
	peer.send = async (frame) => {
		const answer = (result) => peer.push({ id: frame.id, result });
		if (frame.method === "thread/start")
			return answer({ thread: { id: threadId } });
		if (frame.method === "thread/turns/list") {
			assert.equal(frame.params.threadId, threadId);
			return answer({ data: peer.turns });
		}
		if (frame.method !== "turn/start") return base(frame);
		assert.equal(frame.params.threadId, threadId);
		assert.equal(peer.turns.length, 0);
		const turn = { id: turnId, status: "inProgress", items: [] };
		peer.turns = [turn];
		answer({ turn });
		peer.push({ method: "turn/started", params: { threadId, turn } });
		const { endpoint, credential } = configuration.modelAccess;
		const permit = { endpoint, proxyToken: credential };
		void responses(permit, frame.params.model, { threadId, turnId })
			.then((delta) => {
				if (delta)
					peer.push({
						method: "item/agentMessage/delta",
						params: { threadId, turnId, itemId: randomUUID(), delta },
					});
				const end = { ...turn, status: delta ? "completed" : "failed" };
				peer.turns = [end];
				peer.push({
					method: "turn/completed",
					params: { threadId, turn: end },
				});
			})
			.catch(() => peer.close());
	};
	return peer;
}

async function nativeDriver(id, options, fault) {
	if (id === "codex") {
		const { CodexRuntimeDriver } = await source("codex-runtime-driver");
		return CodexRuntimeDriver.openWithBridge(
			{
				...options,
				nativeLane: "official-model-only",
				authorizeExternalAction: options.authorizeModelAction,
			},
			codexPeer,
		);
	}
	if (id === "claude")
		return (await source("claude-runtime-driver")).ClaudeRuntimeDriver.open(
			options,
		);
	const { openRuntimeMessagesTransport } = await source(
		"messages-model-transport",
	);
	const [option] = options.modelOptions;
	const launch = async (
		_directory,
		selection,
		admit,
		resolveCredential,
		openDiagnosticReceipt,
		_project,
		openRequest,
	) => {
		const transport = await openRuntimeMessagesTransport({
			...option,
			effort: selection.reasoningLevel,
			admit,
			resolveCredential,
			openDiagnosticReceipt,
			client: id,
			...(id === "pi" && { openRequest, piAutoCompaction: true }),
		});
		return {
			command: process.execPath,
			args: fault === "unsettled-pi" ? [client, "--omit-settled"] : [client],
			env: {
				peer: id,
				model: option.model,
				...transport.modelAccess,
				...(id === "pi" && { AGENT_INFRA_PI_TRACK_SETTLED: "true" }),
			},
			close: transport.close,
		};
	};
	if (id === "pi") {
		const profile = await (
			await source("pi-bootstrap")
		).configurePiNativeRuntime(options);
		return (await source("pi-runtime-driver")).PiRuntimeDriver.open({
			...profile,
			launch,
		});
	}
	const { GenericAcpRuntimeDriver } = await source("acp-runtime-driver");
	const open = GenericAcpRuntimeDriver.open;
	// Keep the exact OpenCode bootstrap's configuration and model mapping,
	// substituting only the process it would launch in the real Pod.
	GenericAcpRuntimeDriver.open = (profile) => open({ ...profile, launch });
	try {
		return await (await source("opencode-bootstrap")).openOpenCodeRuntime(
			options,
		);
	} finally {
		GenericAcpRuntimeDriver.open = open;
	}
}

export async function ordinaryHost(job, pod, trace, fault, advanceClock, poll) {
	installPeers();
	const { createRuntimeHostApp } = await import(
		"../../apps/agent-runtime-host/src/app.ts"
	);
	const env = (name) =>
		pod.spec.containers[0].env.find((entry) => entry.name === name).value;
	const keys = new Map([
		[
			job.grantKeyId,
			createPublicKey(env("AGENT_INFRA_RUNTIME_GRANT_PUBLIC_KEY")),
		],
	]);
	const validation = {
		expectedIssuer: job.grantIssuer,
		expectedWorkerId: job.workerId,
		now: () => Date.now(),
	};
	const verifyGrantV4 = createRuntimeExecutionGrantValidatorV4(
		keys,
		validation,
	);
	const configuration = JSON.parse(env("AGENT_INFRA_RUNTIME_MODEL_CONFIG"));
	const [{ protocol: _, ...option }] = configuration.modelOptions;
	if (fault === "wrong-model") option.model = option.model + "_other";
	const options = {
		...configuration,
		modelOptions: [option],
		path: join(job.outputDirectory, "driver"),
		authorizeModelAction: async (action) => {
			trace("authorize", { executionId: action.executionId });
			return host.authorizeExternalAction(action);
		},
	};
	const driver = job.transport
		? await sdkDriver(job.templateId, options)
		: await nativeDriver(job.templateId, options, fault);
	const hold = poll && Promise.withResolvers();
	if (advanceClock) {
		const status = driver.getStatus.bind(driver);
		const settled = async (...args) => {
			for (let i = 0; i < 200; i++) {
				const actual = await status(...args);
				if (actual !== "running") return actual;
				await delay(10);
			}
			assert.fail("driver did not complete");
		};
		if (!poll) {
			// The original submission sees completion at its first status lookup.
			driver.getStatus = settled;
		} else {
			// Hold the synthetic response until the first snapshot or renewal.
			// The original Host owns dispatch, pagination and cursor checks.
			const replay = driver.replayEvents.bind(driver);
			let backlog;
			driver.replayEvents = async (ref, executionId, after) => {
				const progress = (index, size) => ({
					schemaVersion: 2,
					adapterEventKey: randomUUID(),
					executionId,
					cursor: "padding-" + index,
					occurredAt: new Date(Date.now()).toISOString(),
					type: "reasoning",
					payload: { kind: "summary", delta: "x".repeat(size) },
				});
				if (backlog) {
					const index = backlog.findIndex((event) => event.cursor === after);
					assert(index >= 0);
					return backlog.slice(index + 1);
				}
				if (poll === "short-page" || poll === "empty-snapshot") {
					hold.resolve();
					assert.equal(await settled(ref, executionId), "completed");
					if (poll === "empty-snapshot" && reads === 1) return [];
					const events = await replay(ref, executionId, after);
					if (poll === "empty-snapshot") return events;
					backlog = [
						...Array.from({ length: 10 }, (_, index) =>
							progress(index, 120 * 1024),
						),
						...events,
					];
					return backlog;
				}
				if (reads <= 2) {
					if (reads === 2 && ["trial-ended", "short-trial"].includes(poll)) {
						// The original operation was accepted before the trial cutoff.
						// Its result can be read without renewing the execution.
						hold.resolve();
						await settled(ref, executionId);
					}
					if (reads === 2 && fault === "renew-denied") {
						hold.resolve();
						assert.equal(await settled(ref, executionId), "completed");
					}
					return poll === "progress" || (poll === "alternating" && reads === 2)
						? [progress(reads, 1)]
						: [];
				}
				return replay(
					ref,
					executionId,
					after?.startsWith("padding-") ? undefined : after,
				);
			};
		}
	}
	const store = await FileRuntimeStore.open(
		join(job.outputDirectory, "host.json"),
	);
	const host = await RuntimeHost.open({
		store,
		driver,
		allowLegacyBusiness: false,
		grantValidation: { expectedIssuer: job.grantIssuer },
		grantValidationV2: validation,
		validateGrantV4: verifyGrantV4,
	});
	const app = createRuntimeHostApp({
		host,
		verifyGrantV4,
		verifyGrantV2: createRuntimeExecutionGrantVerifierV2(keys),
		serviceToken: readFileSync(job.runtimeServiceTokenFile, "utf8").trim(),
		runtimeWorkerId: job.workerId,
	});
	const upstreamRequest = upstream(
		{ ...job, modelId: option.model },
		trace,
		fault,
	);
	let closing;
	const close = () =>
		(closing ??= (async () => {
			await host.close();
			await driver.close();
		})());
	process.once("disconnect", close);
	let reads = 0;
	return {
		beforeHealth() {
			if (fault === "renew-expired" && reads === 2) {
				trace("renew-boundary");
				advanceClock("renewal-expired");
				hold.resolve();
			}
		},
		async upstreamRequest(...args) {
			const response = await upstreamRequest(...args);
			if (hold) await hold.promise;
			return response;
		},
		async request(url, options) {
			const turn = url.pathname === "/internal/runtime/v4/turns";
			if (url.pathname === "/internal/runtime/v3/authorizations/renew") {
				trace("renew", { reads });
				assert(hold);
				const response = await app.fetch(new Request(url, options));
				hold.resolve();
				if (fault === "renew-denied") {
					assert.equal(response.status, 403);
					assert.equal(
						(await response.clone().json()).code,
						"RUNTIME_GRANT_INVALID",
					);
					trace("host-error", { status: response.status });
					await close();
					return response;
				}
				assert.equal(response.status, 200);
				if (fault === "lost-renewal") {
					await close();
					throw new Error("lost renewal response");
				}
				return response;
			}
			assert(turn || url.pathname === "/internal/runtime/v4/events/read");
			if (!turn) assert(++reads <= 50);
			const response = await app.fetch(new Request(url, options));
			const value = await response.clone().json();
			if (!response.ok || (turn && value.result.outcome !== "accepted")) {
				trace("host-error", { status: response.status });
				await close();
			} else if (turn) {
				trace("host", {
					executionId: value.operationId,
					session: sha(value.hostSessionRef),
				});
				if (advanceClock) {
					const { businessRequest } = JSON.parse(options.body);
					const { hostSessionRef, operation } =
						store.readOriginalExecutionKeyScopeV4(businessRequest);
					assert.equal(hostSessionRef, value.hostSessionRef);
					assert.equal(operation.executionId, value.operationId);
					assert.equal(operation.result.status, poll ? "running" : "completed");
					assert.equal(value.result.status, operation.result.status);
					advanceClock();
					trace(poll ? "running-answer" : "completed-answer", {
						executionId: value.operationId,
					});
				}
			} else {
				const { executionId, afterCursor } = JSON.parse(options.body);
				trace("read", {
					executionId,
					afterCursor,
					count: value.events.length,
					cursor: value.events.at(-1)?.cursor ?? afterCursor,
				});
				for (const { type, payload } of value.events) {
					if (type === "operation" && payload.kind === "model") {
						trace("phase", {
							executionId,
							phase: payload.phase,
							model: payload.model,
							operation: sha(payload.operationRef),
							attempt: sha(payload.attemptRef),
						});
						if (payload.phase === "completed")
							trace("model", {
								executionId,
								operationSha256: sha(payload.operationRef),
								attemptSha256: sha(payload.attemptRef),
								usage: payload.usage ?? "unreported",
							});
					}
					if (
						type === "completed" ||
						(type === "status" &&
							["unknown", "failed", "cancelled"].includes(payload.status))
					) {
						trace("terminal", { executionId, status: payload.status });
						await close();
					}
				}
			}
			if (turn && fault === "missing-acceptance") {
				await close();
				throw new Error("lost acceptance");
			}
			if (
				!turn &&
				fault === "lost-terminal" &&
				value.events.some((event) => event.type === "completed")
			)
				throw new Error("lost terminal page");
			return response;
		},
	};
}
