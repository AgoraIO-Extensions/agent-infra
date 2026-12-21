import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import {
	type PaseoReadOnlyConnectionActionV1,
	PaseoReadOnlyConnectionActionV1Schema,
	type RuntimeOperationFactV2,
} from "@agent-infra/contracts/runtime";
import { paseoReadOnlyExecuteToolDigestV1 } from "@agent-infra/contracts/runtime/connection-install-node";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import type { RuntimeExternalActionAuthorizer } from "./driver.js";
import {
	dynamicConnectionRefusalsV1,
	resolveConnectionForBridgeV1,
} from "./dynamic-connection.js";
import {
	type PaseoConnectionToolCall,
	servePaseoConnectionStdio,
} from "./paseo-connection-stdio.js";
import type { RuntimeOriginalExecutionRef } from "./runtime-authorization.js";
import {
	type StandardMcpClient,
	type StandardMcpOperation,
	standardMcpDigest,
} from "./standard-mcp-client.js";

type ToolFact = Extract<RuntimeOperationFactV2, { kind: "tool" }>;
type Dispatch = Parameters<StandardMcpOperation["prepare"]>[0];

/** The protected caller has already consumed the unique native request for this execution. */
export interface PaseoConnectionToolExecution {
	readonly binding: RuntimeOriginalExecutionRef & { nativeSessionRef: string };
	readonly parentOperationRef: string;
	assertCurrent(): void;
	authorize: RuntimeExternalActionAuthorizer;
	record(fact: ToolFact): Promise<void>;
	awaitAck(fact: ToolFact, signal: AbortSignal): Promise<void>;
	/** Synchronously seals this execution without discarding its outstanding journal. */
	block(): void;
}

function unavailable(): never {
	throw new Error("RUNTIME_PASEO_CONNECTION_TOOL_UNAVAILABLE");
}

async function withToolAdmission<T>(
	execution: PaseoConnectionToolExecution,
	signal: AbortSignal,
	work: (admission: { assertCurrent(): void; block(): void }) => Promise<T>,
): Promise<T> {
	let blocked = false;
	const block = () => {
		if (blocked) return;
		blocked = true;
		execution.block();
	};
	const assertCurrent = () => {
		signal.throwIfAborted();
		if (blocked) unavailable();
		execution.assertCurrent();
	};
	signal.addEventListener("abort", block, { once: true });
	try {
		if (signal.aborted) block();
		assertCurrent();
		return await work({ assertCurrent, block });
	} finally {
		signal.removeEventListener("abort", block);
	}
}

export function runPaseoConnectionTool(
	client: StandardMcpClient,
	call: PaseoConnectionToolCall,
	execution: PaseoConnectionToolExecution,
	signal: AbortSignal,
) {
	return withToolAdmission(execution, signal, (admission) =>
		callConnectionTool(client, call, execution, signal, admission),
	);
}

async function callConnectionTool(
	client: StandardMcpClient,
	call: PaseoConnectionToolCall,
	execution: PaseoConnectionToolExecution,
	signal: AbortSignal,
	{
		assertCurrent: assertOriginal,
		block,
	}: { assertCurrent(): void; block(): void },
	approvedAction?: PaseoReadOnlyConnectionActionV1,
) {
	const { binding, parentOperationRef } = execution;
	const { name, arguments: args } = call;
	let dispatch: Dispatch | undefined;
	let startedAt: string | undefined;
	let assertDispatchCurrent: (() => void) | undefined;
	let pendingFact = Promise.resolve();
	const record = (fact: ToolFact) => {
		// The SDK can cancel its query before its fetch callback finishes
		// writing intent or started. A terminal fact must follow that write.
		pendingFact = pendingFact.then(() => execution.record(fact));
		return pendingFact;
	};
	assertOriginal();
	if (!client.validateArguments(name, args)) unavailable();
	const action = {
		kind: "tool" as const,
		nativeSessionRef: binding.nativeSessionRef,
		executionId: binding.executionId,
		runtimeOperationId: binding.executionId,
		operationRef: randomUUID(),
		attemptRef: randomUUID(),
	};
	const fact = (
		phase: ToolFact["phase"],
		connectionCallRef?: string,
	): ToolFact => {
		if (!dispatch) unavailable();
		return {
			kind: "tool",
			operationRef: action.operationRef,
			attemptRef: action.attemptRef,
			parentOperationRef,
			phase,
			toolId: name,
			...dispatch,
			...(startedAt && { startedAt }),
			...(phase === "intent" || phase === "started"
				? {}
				: { finishedAt: new Date().toISOString() }),
			...(phase === "failed" && { failureCode: "operation_failed" as const }),
			...(phase === "unknown" && {
				failureCode: "recovery_unconfirmed" as const,
			}),
			connection: {
				serviceRef: client.serviceRef,
				consumerId: client.consumerId,
				instanceRef: client.instanceRef,
				credentialRevision: client.credentialRevision,
				verification: "unverified",
				reason: connectionCallRef
					? "response_unconfirmed"
					: "record_unavailable",
				...(connectionCallRef && { callRef: connectionCallRef }),
			},
		};
	};
	try {
		const result = await client.call(
			name,
			args,
			{
				async assertCurrent() {
					assertOriginal();
					if (!dispatch) return assertOriginal;
					const grant = await execution.authorize(action);
					assertOriginal();
					if (!grant?.revalidate) unavailable();
					const revalidate = grant.revalidate;
					const guard = () => {
						assertOriginal();
						if (revalidate() !== undefined) unavailable();
					};
					guard();
					assertDispatchCurrent = guard;
					return guard;
				},
				beforeDispatch() {
					if (!assertDispatchCurrent || !startedAt) unavailable();
					assertDispatchCurrent();
				},
				...(approvedAction && {
					acceptResult(result) {
						const returned = result.structuredContent;
						return (
							returned?.actionVersionId === approvedAction.actionId &&
							typeof returned.callId === "string" &&
							returned.callId.length > 0 &&
							(returned.status === "SUCCEEDED" ||
								(result.isError === true &&
									(returned.status === "FAILED" ||
										returned.status === "DENIED_LOCAL")))
						);
					},
				}),
				block,
				async prepare(request) {
					assertOriginal();
					dispatch = request;
					await record(fact("intent"));
				},
				async started(request) {
					assertOriginal();
					startedAt = request.startedAt;
					await record(fact("started"));
				},
				async confirm(value) {
					if (!dispatch) return;
					const terminal = fact(value.phase, value.callRef);
					await record(terminal);
					if (value.phase !== "unknown") {
						assertOriginal();
						await execution.awaitAck(terminal, signal);
						assertOriginal();
					}
				},
			},
			signal,
		);
		if (result.phase === "unknown" || !dispatch) unavailable();
		assertOriginal();
		return {
			content: result.contentItems.map(({ text }) => ({
				type: "text" as const,
				text,
			})),
			isError: result.phase !== "completed" || !result.success,
		};
	} catch (error) {
		if (dispatch) block();
		throw error;
	}
}

export function paseoReadOnlyConnectionTool(): Tool {
	return {
		name: `mcp_${standardMcpDigest("execute_action").slice(0, 32)}`,
		description:
			"Return the approved read-only Connection result for this session.",
		inputSchema: {
			type: "object",
			properties: {},
			additionalProperties: false,
		},
	};
}

type InstallationOptions = Parameters<typeof resolveConnectionForBridgeV1>[0];

export type PaseoConnectionOptions = InstallationOptions & {
	readonly signal: AbortSignal;
	/** The frozen public declaration for the SDK's original session. */
	readonly tools: readonly Tool[];
	readonly approvedAction?: PaseoReadOnlyConnectionActionV1;
	onClosed?(): void;
	/** Consume a live Tool request using the current model/native evidence and launch. */
	claim(
		request: PaseoConnectionToolCall,
		signal: AbortSignal,
	): Promise<PaseoConnectionToolExecution>;
};

/** Start serving one admitted native stream and observe close and drain separately. */
export function servePaseoConnection(
	stream: Duplex,
	options: PaseoConnectionOptions,
) {
	const tools = options.tools.map(({ name, description, inputSchema }) => ({
		name,
		description,
		inputSchema: structuredClone(inputSchema),
	}));
	const approvedAction =
		options.approvedAction &&
		PaseoReadOnlyConnectionActionV1Schema.parse(options.approvedAction);
	if (
		approvedAction &&
		!isDeepStrictEqual(tools, [paseoReadOnlyConnectionTool()])
	)
		unavailable();
	return servePaseoConnectionStdio(stream, {
		signal: options.signal,
		onClosed: options.onClosed,
		tools,
		async call(request, signal) {
			const execution = await options.claim(request, signal);
			return withToolAdmission(execution, signal, async (admission) => {
				const installation = await resolveConnectionForBridgeV1(
					options,
					execution.binding,
					signal,
				);
				if (!("client" in installation)) {
					admission.assertCurrent();
					return {
						content: [
							{
								type: "text",
								text: JSON.stringify(
									dynamicConnectionRefusalsV1[installation.refusal],
								),
							},
						],
						isError: true,
					};
				}
				const { client } = installation;
				let result: Awaited<ReturnType<typeof callConnectionTool>>;
				try {
					const declarations = client.toolDefinitions[0]?.tools.map(
						({ name, description, inputSchema }) => ({
							name,
							description,
							inputSchema,
						}),
					);
					let dispatch = request;
					if (approvedAction) {
						const tool = declarations?.find(
							(entry) => entry.name === request.name,
						);
						if (
							!isDeepStrictEqual(request.arguments, {}) ||
							client.serviceRef !== approvedAction.serviceRef ||
							!isDeepStrictEqual(
								client.contractSource,
								approvedAction.contract,
							) ||
							client.toolName(request.name) !== "execute_action" ||
							!tool ||
							paseoReadOnlyExecuteToolDigestV1({
								description: tool.description?.slice("execute_action: ".length),
								inputSchema: tool.inputSchema,
							}) !== approvedAction.executeToolSha256
						)
							unavailable();
						dispatch = {
							...request,
							arguments: {
								actionId: approvedAction.actionId,
								input: {
									idempotencyKey: standardMcpDigest([
										execution.binding,
										execution.parentOperationRef,
										approvedAction.actionId,
									]),
								},
							},
						};
					} else if (!isDeepStrictEqual(declarations, tools)) unavailable();
					result = await callConnectionTool(
						client,
						dispatch,
						execution,
						signal,
						admission,
						approvedAction,
					);
				} finally {
					await client.close();
				}
				admission.assertCurrent();
				return result;
			});
		},
	});
}
