import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { RuntimeOperationFactV2 } from "@agent-infra/contracts/runtime";
import {
	forwardClaudeMessages,
	type MessagesToolUse,
} from "./claude-messages-stream.js";
import { validateModelAccess } from "./codex-app-server-bridge.js";
import type { RuntimeModelAccessV1 } from "./driver.js";
import openCodeRelease from "./opencode-release.json" with { type: "json" };
import { P3EgressError, p3PreflightLatchedV1 } from "./p3-model-egress.js";

export type RuntimeMessagesTransportStage =
	| "request"
	| "admission"
	| "credential"
	| "upstream_http"
	| "upstream_content_type"
	| "stream_validation"
	| "transport"
	| "abort";

export interface RuntimeMessagesTransportDiagnostic {
	readonly stage: RuntimeMessagesTransportStage;
	readonly failureCode?: NonNullable<RuntimeOperationFactV2["failureCode"]>;
	readonly sent: boolean;
	readonly durationMs: number;
	readonly statusCode?: number;
	readonly statusClass?: "1xx" | "2xx" | "3xx" | "4xx" | "5xx";
	readonly usage?: {
		readonly inputTokens?: number;
		readonly outputTokens?: number;
		readonly cachedInputTokens?: number;
	};
}

export type RuntimeMessagesDiagnosticReceipt = (
	state: "sent" | "completed" | "failed" | "unknown",
	endTurn: boolean,
	diagnostic: RuntimeMessagesTransportDiagnostic,
) => Promise<void>;

export type RuntimeMessagesPurpose =
	| "main"
	| "web-fetch"
	| "web-search"
	| "count-tokens";
export interface RuntimeMessagesRequest {
	readonly resolveCredential?: () => Promise<string | RuntimeModelAccessV1>;
	readonly revalidate?: () => void;
	readonly receipt?: RuntimeMessagesTransportOptions["receipt"];
	/** Private parsed evidence for the original execution; never published as diagnostics. */
	readonly completeToolUse?: (calls: readonly MessagesToolUse[]) => void;
}

export interface RuntimeMessagesTransportOptions {
	/** Local API model ID for a trusted client configuration. */
	readonly clientModel?: string;
	readonly projectReads?: {
		verifySources(): Promise<void>;
		revalidate(): void;
	};
	readonly client?: "claude" | "opencode" | "pi";
	/** Request size advertised by the selected model in the pinned Pi catalog. */
	readonly maxRequestBytes?: number;
	readonly textOnly?: true;
	/** Tool names admitted for this browser execution. Only client-defined tools are accepted. */
	readonly permittedClientTools?: readonly string[];
	readonly paseoConnectionTool?: string;
	readonly piWorkspaceRead?: boolean;
	readonly piWorkspaceFiles?: boolean;
	/** The pinned native Pi owns recovery from a confirmed rejected context. */
	readonly piAutoCompaction?: true;
	readonly openCodeSkills?: {
		readonly folders: readonly string[];
		commitMutation?(
			id: string,
			bytes: AsyncIterable<Uint8Array>,
		): Promise<void>;
		verifySources(): Promise<void>;
		revalidate(): void;
	};
	/** Pod-scoped Pi reader. Its paths and tool grant are resolved by Host. */
	readonly piSkills?: {
		readonly folders: readonly string[];
		readonly observedReads?: Set<string>;
		readonly read: (
			path: string,
			send: (chunk: Buffer) => Promise<void>,
		) => Promise<void>;
	};
	readonly endpoint: string;
	readonly credential?: string;
	/** V4 execution-key delivery. Resolved immediately before each upstream request. */
	readonly resolveCredential?: () => Promise<string | RuntimeModelAccessV1>;
	readonly authentication: "api-key" | "bearer";
	readonly model: string;
	readonly effort: string;
	readonly admit: () => Promise<void>;
	readonly fetch?: typeof fetch;
	/** Observation only: capture a trusted binding without changing request admission. */
	readonly openDiagnosticReceipt?: () =>
		| RuntimeMessagesDiagnosticReceipt
		| undefined;
	/** Trusted Driver admission per actual HTTP request, never a native-provided identity. */
	readonly openRequest?: (
		purpose: RuntimeMessagesPurpose,
	) => Promise<RuntimeMessagesRequest>;
	readonly receipt?: (
		state: "sent" | "completed" | "failed" | "unknown",
		endTurn: boolean,
		diagnostic?: RuntimeMessagesTransportDiagnostic,
	) => Promise<void>;
}

const allowedBetas = new Set(
	"structured-outputs-2025-11-13,fine-grained-tool-streaming-2025-05-14,claude-code-20250219,interleaved-thinking-2025-05-14,thinking-token-count-2026-05-13,context-management-2025-06-27,prompt-caching-scope-2026-01-05,mid-conversation-system-2026-04-07,effort-2025-11-24,fallback-credit-2026-06-01".split(
		",",
	),
);

const failureBody = JSON.stringify({
	type: "error",
	error: {
		type: "invalid_request_error",
		message: "Runtime model request failed",
	},
});
/** Only a recognized Anthropic rejection can let native Pi shorten and resubmit the context. */
async function knownPiContextOverflow(response: Response) {
	if (
		response.status !== 400 ||
		!response.body ||
		response.headers
			.get("content-type")
			?.split(";")[0]
			?.trim()
			.toLowerCase() !== "application/json"
	)
		return false;
	try {
		const chunks: Uint8Array[] = [];
		let bytes = 0;
		// A short error body can still stall. Preserve the known HTTP failure
		// when its optional classification cannot finish promptly.
		const errorBody = response.body.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>(),
			{ signal: AbortSignal.timeout(2_000) },
		);
		for await (const chunk of errorBody) {
			bytes += chunk.length;
			if (bytes > 16_384) return false;
			chunks.push(chunk);
		}
		const body = JSON.parse(
			new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
		);
		if (
			body?.type !== "error" ||
			body.error?.type !== "invalid_request_error" ||
			typeof body.error.message !== "string"
		)
			return false;
		const limit =
			/^prompt is too long: ([1-9]\d{0,9}) tokens > ([1-9]\d{0,9}) maximum$/.exec(
				body.error.message,
			);
		return !!limit && Number(limit[1]) > Number(limit[2]);
	} catch {
		return false;
	}
}
function reject(
	response: ServerResponse,
	status = 400,
	capability?: "web-search" | "web-fetch",
) {
	const body = capability
		? JSON.stringify({
				type: "error",
				error: {
					type: "invalid_request_error",
					message:
						capability === "web-search"
							? "Native WebSearch is unavailable from the approved model endpoint."
							: "Native WebFetch content processing is unavailable from the approved model endpoint.",
				},
			})
		: failureBody;
	if (!response.headersSent) {
		response.writeHead(status, { "content-type": "application/json" });
		response.end(body);
	} else response.end(`event: error\ndata: ${body}\n\n`);
}

/** One Query, one fixed option. No discovery, routing, retries, or user-supplied upstream headers. */
export async function openRuntimeMessagesTransport(
	options: RuntimeMessagesTransportOptions,
) {
	const access =
		options.credential === undefined
			? undefined
			: validateModelAccess({
					endpoint: options.endpoint,
					credential: options.credential,
				});
	if (
		(!access && !options.resolveCredential && !options.openRequest) ||
		!["api-key", "bearer"].includes(options.authentication) ||
		!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(options.model) ||
		!["low", "medium", "high", "xhigh", "max"].includes(options.effort)
	)
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	const permittedTools =
		options.permittedClientTools ||
		options.openCodeSkills ||
		options.piSkills ||
		options.piWorkspaceRead
			? new Set([
					...(options.permittedClientTools ?? []),
					...(options.client === "opencode" &&
					options.openCodeSkills?.commitMutation
						? ["write", "edit"]
						: []),
					...(options.piWorkspaceRead && options.piWorkspaceFiles
						? ["write", "edit", "ls", "find", "grep"]
						: []),
					...(options.piSkills ||
					options.piWorkspaceRead ||
					options.openCodeSkills
						? ["read"]
						: []),
				])
			: undefined;
	const token = randomBytes(32).toString("hex");
	const controllers = new Set<AbortController>();
	const pending = new Set<Promise<void>>();
	const pendingDiagnostics = new Set<Promise<void>>();
	let closed = false;
	let admitted = false;
	let active = 0;
	let failure: "failed" | "unknown" | undefined;
	const seal = (outcome: "failed" | "unknown") => {
		if (failure !== "unknown") failure = outcome;
	};
	const server = createServer((request, response) => {
		const operation = (async () => {
			const skillList =
				options.client === "pi" && request.url === "/pi/skills"
					? options.piSkills?.folders
					: options.client === "opencode" && request.url === "/opencode/skills"
						? options.openCodeSkills?.folders
						: undefined;
			const mutation =
				options.client === "opencode" &&
				request.url === "/opencode/workspace-commit"
					? options.openCodeSkills?.commitMutation
					: undefined;
			const skillReader =
				options.client === "pi" && request.url === "/pi/skill-read"
					? options.piSkills?.read
					: undefined;
			if (
				closed ||
				failure ||
				request.method !== (skillList ? "GET" : "POST") ||
				(options.client === "opencode" || options.client === "pi"
					? request.headers["x-api-key"] !== token
					: request.headers.authorization !== `Bearer ${token}`) ||
				(!skillList &&
					!skillReader &&
					!mutation &&
					![
						"/v1/messages",
						"/v1/messages?beta=true",
						"/v1/messages/count_tokens",
						"/v1/messages/count_tokens?beta=true",
					].includes(request.url ?? ""))
			) {
				request.resume();
				reject(response);
				return;
			}
			if (skillList) {
				response
					.writeHead(200, {
						"content-type": "application/json",
						"cache-control": "no-store",
					})
					.end(JSON.stringify(skillList));
				return;
			}
			if (active >= (options.openRequest ? 4 : 1)) {
				request.resume();
				reject(response);
				return;
			}
			active++;
			let diagnosticReceipt: RuntimeMessagesDiagnosticReceipt | undefined;
			const bindDiagnostic = () => {
				try {
					if (!skillReader && !request.url?.includes("/count_tokens"))
						diagnosticReceipt = options.openDiagnosticReceipt?.();
				} catch {
					// Diagnostics cannot authorize, retry, or fail a model request.
				}
			};
			if (!options.openRequest) bindDiagnostic();
			const controller = new AbortController();
			controllers.add(controller);
			response.once("close", () => {
				if (!response.writableFinished) controller.abort();
			});
			let sent = false;
			let stage: RuntimeMessagesTransportStage = "request";
			let statusCode: number | undefined;
			let requestContext: RuntimeMessagesRequest | undefined;
			let usage: RuntimeMessagesTransportDiagnostic["usage"];
			const assertOpen = () => {
				if (closed || failure || controller.signal.aborted)
					throw new Error("RUNTIME_MODEL_QUERY_SEALED");
			};
			const receipt: NonNullable<
				RuntimeMessagesTransportOptions["receipt"]
			> = async (...args) => {
				await (requestContext?.receipt ?? options.receipt)?.(...args);
				if (args[2] && diagnosticReceipt && pendingDiagnostics.size < 16) {
					try {
						const recording = Promise.resolve(
							diagnosticReceipt(args[0], args[1], args[2]),
						);
						pendingDiagnostics.add(recording);
						void recording.then(
							() => pendingDiagnostics.delete(recording),
							() => pendingDiagnostics.delete(recording),
						);
					} catch {
						// A failed observation must not alter the transport outcome.
					}
				}
			};
			const startedAt = Date.now();
			const diagnostic = (): RuntimeMessagesTransportDiagnostic => {
				const safeStatusCode =
					statusCode !== undefined && statusCode >= 100 && statusCode <= 599
						? statusCode
						: undefined;
				return {
					stage,
					sent,
					durationMs: Math.max(0, Date.now() - startedAt),
					...(usage ? { usage } : {}),
					...(safeStatusCode === undefined
						? {}
						: {
								statusCode: safeStatusCode,
								statusClass: `${Math.floor(safeStatusCode / 100)}xx` as
									| "1xx"
									| "2xx"
									| "3xx"
									| "4xx"
									| "5xx",
							}),
				};
			};
			try {
				if (mutation) {
					const call = request.headers["x-agent-infra-tool-call"];
					if (typeof call !== "string" || !call) throw new Error();
					assertOpen();
					await mutation(decodeURIComponent(call), request);
					response.writeHead(204, { "cache-control": "no-store" }).end();
					return;
				}
				const chunks: Buffer[] = [];
				let size = 0;
				for await (const chunk of request) {
					size += chunk.length;
					// Linux pathname arguments include a NUL byte in PATH_MAX (4096).
					if (
						size >
						(skillReader ? 4095 : (options.maxRequestBytes ?? 16_777_216))
					)
						throw new Error();
					chunks.push(chunk);
				}
				if (skillReader) {
					assertOpen();
					const path = new TextDecoder("utf-8", { fatal: true }).decode(
						Buffer.concat(chunks),
					);
					response.setHeader("content-type", "application/octet-stream");
					response.setHeader("cache-control", "no-store");
					const call = request.headers["x-agent-infra-pi-read-call"];
					const observed = options.piSkills?.observedReads;
					if (observed) {
						if (typeof call !== "string" || !/^[a-f0-9]{64}$/.test(call))
							throw new Error("RUNTIME_TOOLS_UNAVAILABLE");
						observed.add(call);
					}
					await skillReader(path, async (chunk) => {
						assertOpen();
						if (!response.write(chunk))
							await once(response, "drain", { signal: controller.signal });
					});
					assertOpen();
					response.end();
					return;
				}
				const body = JSON.parse(
					new TextDecoder("utf-8", { fatal: true }).decode(
						Buffer.concat(chunks),
					),
				);
				assertOpen();
				if (
					options.textOnly &&
					(body.tool_choice !== undefined ||
						(body.tools !== undefined &&
							(!Array.isArray(body.tools) || body.tools.length)))
				)
					throw new Error("RUNTIME_TOOLS_UNAVAILABLE");
				if (permittedTools) {
					const tools = body.tools;
					const autoChoice =
						(options.client === "opencode" ||
							options.paseoConnectionTool !== undefined) &&
						body.tool_choice?.type === "auto" &&
						Object.keys(body.tool_choice).length === 1;
					if (
						(body.tool_choice !== undefined && !autoChoice) ||
						(tools !== undefined &&
							(!Array.isArray(tools) ||
								(options.paseoConnectionTool !== undefined &&
									tools.length > 1) ||
								(options.client === "opencode" &&
									new Set(
										tools.map((tool: { name?: unknown } | null) => tool?.name),
									).size !== tools.length) ||
								tools.some(
									(tool: { name?: unknown; type?: unknown } | null) =>
										!tool ||
										typeof tool.name !== "string" ||
										!permittedTools.has(tool.name) ||
										(tool.type !== undefined &&
											!(
												options.paseoConnectionTool === tool.name &&
												tool.type === "custom"
											)),
								)))
					)
						throw new Error("RUNTIME_TOOLS_UNAVAILABLE");
				}
				const counting = request.url?.includes("/count_tokens");
				const auxiliary =
					options.client !== "opencode" &&
					options.client !== "pi" &&
					options.openRequest &&
					body.thinking?.type === "disabled";
				const purpose: RuntimeMessagesPurpose = counting
					? "count-tokens"
					: !auxiliary
						? "main"
						: Array.isArray(body.tools) &&
								body.tools.length === 0 &&
								body.tool_choice === undefined
							? "web-fetch"
							: "web-search";
				if (
					purpose !== "web-search" &&
					Array.isArray(body.tools) &&
					body.tools.some(
						(tool: { type?: unknown }) =>
							typeof tool?.type === "string" &&
							tool.type.startsWith("web_search"),
					)
				)
					throw new Error();
				if (
					purpose === "web-search" &&
					!(
						Array.isArray(body.tools) &&
						body.tools.length === 1 &&
						body.tools[0]?.type === "web_search_20250305" &&
						body.tools[0]?.name === "web_search" &&
						Object.keys(body.tools[0]).every((key) =>
							[
								"name",
								"type",
								"max_uses",
								"allowed_domains",
								"blocked_domains",
								"user_location",
							].includes(key),
						) &&
						body.tool_choice?.type === "tool" &&
						body.tool_choice?.name === "web_search"
					)
				)
					throw new Error();
				if (
					closed ||
					controller.signal.aborted ||
					body.model !== (options.clientModel ?? options.model) ||
					!Array.isArray(body.messages) ||
					(!counting &&
						(body.stream !== true ||
							body.output_config?.effort !== options.effort ||
							body.thinking?.type !== (auxiliary ? "disabled" : "adaptive")))
				)
					throw new Error();
				const beta = request.headers["anthropic-beta"];
				const requestedBetas = typeof beta === "string" ? beta.split(",") : [];
				if (
					(beta !== undefined && typeof beta !== "string") ||
					requestedBetas.some((value) => !allowedBetas.has(value)) ||
					new Set(requestedBetas).size !== requestedBetas.length
				)
					throw new Error();
				if (!admitted || options.client === "pi") {
					stage = "admission";
					await options.admit();
					assertOpen();
					admitted = true;
				}
				assertOpen();
				requestContext = await options.openRequest?.(purpose);
				// Per-request model intent now exists, including native compaction.
				if (requestContext) bindDiagnostic();
				assertOpen();
				stage = "credential";
				const resolveCredential =
					requestContext?.resolveCredential ?? options.resolveCredential;
				const resolved = resolveCredential
					? await resolveCredential()
					: options.credential;
				const credential =
					typeof resolved === "object" ? resolved.credential : resolved;
				const modelEgress =
					typeof resolved === "object" ? resolved.modelEgress : undefined;
				assertOpen();
				const requestAccess = validateModelAccess({
					endpoint: options.endpoint,
					credential,
				});
				if (!requestAccess) throw new Error();
				// The p3 preflight process never falls back to an unconstrained fetch.
				if (p3PreflightLatchedV1() && !modelEgress) throw new Error();
				const headers: Record<string, string> = {
					"content-type": "application/json",
					"anthropic-version": "2023-06-01",
					"user-agent":
						options.client === "pi"
							? "agent-infra-pi/0.99.0"
							: options.client === "opencode"
								? `agent-infra-opencode/${openCodeRelease.nativeVersion}`
								: "claude-cli/2.1.246 (external, sdk-ts, agent-sdk/0.3.246)",
					"x-app": "cli",
				};
				if (typeof beta === "string") headers["anthropic-beta"] = beta;
				if (options.authentication === "api-key")
					headers["x-api-key"] = requestAccess.credential;
				else headers.authorization = `Bearer ${requestAccess.credential}`;
				stage = "upstream_http";
				if (!counting || options.openRequest)
					await receipt("sent", false, diagnostic());
				assertOpen();
				const reads = options.openCodeSkills ?? options.projectReads;
				if (reads) {
					await reads.verifySources();
					reads.revalidate();
				}
				requestContext?.revalidate?.();
				assertOpen();
				sent = true;
				const url = `${requestAccess.endpoint.replace(/\/$/, "")}${request.url}`;
				const upstreamBody = JSON.stringify(
					options.clientModel ? { ...body, model: options.model } : body,
				);
				const upstream = modelEgress
					? await modelEgress
							.send({
								url,
								headers,
								body: upstreamBody,
								signal: controller.signal,
								assertCurrent: () => {
									assertOpen();
									reads?.revalidate();
									requestContext?.revalidate?.();
								},
							})
							.catch((error: unknown) => {
								// Refused before W: nothing was sent.
								if (error instanceof P3EgressError && !error.written)
									sent = false;
								throw error;
							})
					: await (options.fetch ?? fetch)(url, {
							method: "POST",
							headers,
							body: upstreamBody,
							redirect: "error",
							signal: controller.signal,
						});

				if (!upstream.ok) {
					statusCode = upstream.status;
					if (
						options.piAutoCompaction &&
						purpose === "main" &&
						(await knownPiContextOverflow(upstream))
					) {
						await receipt("failed", false, diagnostic());
						response.writeHead(400, { "content-type": "application/json" });
						response.end(
							JSON.stringify({
								type: "error",
								error: {
									type: "invalid_request_error",
									message: "prompt is too long",
								},
							}),
						);
						return;
					}
					void upstream.body?.cancel().catch(() => {});
					const outcome = upstream.status >= 500 ? "unknown" : "failed";
					// A known auxiliary rejection is an ordinary tool failure. An
					// uncertain send still seals the entire Query against replay.
					if (
						![400, 404, 422].includes(upstream.status) ||
						purpose === "main" ||
						purpose === "count-tokens"
					)
						seal(outcome);
					await receipt(outcome, false, diagnostic());
					reject(
						response,
						400,
						purpose === "web-search" || purpose === "web-fetch"
							? purpose
							: undefined,
					);
					return;
				}
				if (counting) {
					stage = "stream_validation";
					if (!upstream.body) throw new Error();
					const chunks: Uint8Array[] = [];
					let length = 0;
					for await (const chunk of upstream.body) {
						length += chunk.byteLength;
						if (length > 1_048_576) throw new Error();
						chunks.push(chunk);
					}
					const value = JSON.parse(
						new TextDecoder("utf-8", { fatal: true }).decode(
							Buffer.concat(chunks),
						),
					);
					if (
						!value ||
						typeof value !== "object" ||
						Object.keys(value).length !== 1 ||
						!Number.isSafeInteger(value.input_tokens) ||
						value.input_tokens < 0
					)
						throw new Error();
					response.writeHead(200, { "content-type": "application/json" });
					if (options.openRequest)
						await receipt("completed", false, diagnostic());
					response.end(JSON.stringify({ input_tokens: value.input_tokens }));
					return;
				}
				if (!upstream.body) {
					stage = "upstream_content_type";
					throw new Error();
				}
				if (
					!/^text\/event-stream(?:;|$)/i.test(
						upstream.headers.get("content-type") ?? "",
					)
				) {
					stage = "upstream_content_type";
					void upstream.body?.cancel().catch(() => {});
					throw new Error();
				}
				stage = "stream_validation";
				await forwardClaudeMessages(
					upstream.body,
					response,
					options.model,
					[requestAccess.credential, requestAccess.endpoint],
					controller.signal,
					async (reason, receivedUsage, calls) => {
						usage = receivedUsage;
						await receipt("completed", reason === "end_turn", diagnostic());
						if (requestContext?.completeToolUse) {
							assertOpen();
							requestContext.revalidate?.();
							requestContext.completeToolUse(calls);
						}
					},
					{
						serverSearch: purpose === "web-search",
						piTextDeltas: options.client === "pi",
						observeTools: requestContext?.completeToolUse !== undefined,
					},
				);
			} catch {
				if (skillReader) {
					if (response.headersSent) response.destroy();
					else reject(response, 403);
					return;
				}
				if (controller.signal.aborted) stage = "abort";
				else if (sent && stage === "upstream_http") stage = "transport";
				controller.abort();
				const outcome = sent ? "unknown" : "failed";
				seal(outcome);
				try {
					await receipt(outcome, false, diagnostic());
				} catch {
					seal("unknown");
				}
				reject(response);
			} finally {
				active--;
				controllers.delete(controller);
			}
		})();
		pending.add(operation);
		void operation.then(
			() => pending.delete(operation),
			() => {
				failure = "unknown";
				response.destroy();
				pending.delete(operation);
			},
		);
	});
	server.requestTimeout = 30_000;
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});
	server.unref();
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	return {
		modelAccess: {
			endpoint: `http://127.0.0.1:${address.port}`,
			credential: token,
		},
		/** Start a new Execution on a reused native session. */
		beginTurn() {
			if (active !== 0 || closed) throw new Error("RUNTIME_MODEL_QUERY_ACTIVE");
			admitted = false;
			failure = undefined;
		},
		failure: () => failure,
		async close() {
			if (closed) return;
			closed = true;
			for (const controller of controllers) controller.abort();
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await Promise.allSettled(pending);
		},
	};
}
