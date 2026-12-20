import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, open, realpath, unlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type {
	BrowserCapabilityAvailableV1,
	RuntimeOperationFactV2,
} from "@agent-infra/contracts/runtime";
import { createBrowserMcpGatewayV1 } from "./browser-mcp-gateway.js";
import type {
	RuntimeBrowserToolExecutionResultV1,
	RuntimeExternalActionAuthorizer,
} from "./driver.js";
import type {
	NativeSessionOptions,
	SessionRuntimeDriverOptions,
} from "./session-runtime-driver.js";

export const piPaseoBrowserOperations = [
	"navigate",
	"observe",
	"interact",
	"files",
	"handoff",
] as const;
export type PiPaseoBrowserOperation = (typeof piPaseoBrowserOperations)[number];

export interface PiPaseoBrowserPermit {
	readonly port: number;
	readonly token: string;
	readonly operations: readonly PiPaseoBrowserOperation[];
}

export function paseoBrowserAcceptsAttachments(
	browser: NativeSessionOptions["browser"],
	projection: SessionRuntimeDriverOptions["browserCapability"],
): boolean {
	const capability =
		typeof projection === "function" ? projection() : projection;
	return (
		!!browser &&
		!!capability &&
		browser.capabilityVersion === capability.capabilityVersion &&
		browser.binding.imageDigest.split("@").at(-1) ===
			capability.provenance.imageDigest &&
		browser.isCurrent?.() !== false &&
		capability.operations.includes("files")
	);
}

export function paseoMessagesSupportsInput(
	input: Parameters<
		NonNullable<SessionRuntimeDriverOptions["supportsInput"]>
	>[0],
	browser: NativeSessionOptions["browser"],
	projection: SessionRuntimeDriverOptions["browserCapability"],
): boolean {
	const text = "text" in input ? input.text.trim() : "";
	if (text.startsWith("/")) return false;
	return input.attachments.length
		? paseoBrowserAcceptsAttachments(browser, projection)
		: text.length > 0;
}

export function piPaseoBrowserTools(
	operations: readonly PiPaseoBrowserOperation[],
) {
	return [
		...operations.map(
			(operation) => `mcp__agent-infra-browser__browser_${operation}`,
		),
		"mcp__agent-infra-browser__write_report",
	];
}

export function piPaseoBrowserLaunch(
	permit: PiPaseoBrowserPermit,
	skillRead = false,
	workspaceFiles = false,
) {
	return {
		args: [
			"--tools",
			[
				...piPaseoBrowserTools(permit.operations),
				...(skillRead ? ["read"] : []),
				...(workspaceFiles ? ["write", "edit", "ls", "find", "grep"] : []),
			].join(","),
			"--extension",
			fileURLToPath(
				new URL("../dist/pi-paseo-browser-policy.mjs", import.meta.url),
			),
		],
		env: {
			AGENT_INFRA_PI_BROWSER_MCP_URL: `http://127.0.0.1:${permit.port}/mcp`,
			AGENT_INFRA_PI_BROWSER_MCP_TOKEN: permit.token,
		},
	};
}

async function writeWorkspaceReport(
	cwd: string,
	args: Record<string, unknown>,
	revalidate: () => void,
) {
	const { path, content } = args;
	if (
		typeof path !== "string" ||
		!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.txt$/.test(path) ||
		typeof content !== "string" ||
		Buffer.byteLength(content) > 65_536 ||
		Object.keys(args).length !== 2 ||
		(await realpath(cwd)) !== cwd
	)
		return undefined;
	const directory = await open(
		cwd,
		constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
	);
	const root =
		process.platform === "linux" ? "/proc/self/fd/" + directory.fd : cwd;
	const temporary = join(root, ".report-" + randomUUID());
	try {
		const file = await open(temporary, "wx", 0o600);
		try {
			try {
				await file.writeFile(content);
			} finally {
				await file.close();
			}
			if ((await realpath(root)) !== cwd) return undefined;
			revalidate();
			await link(temporary, join(root, path));
			return path;
		} finally {
			await unlink(temporary);
		}
	} finally {
		await directory.close();
	}
}

/** Open a Host-owned gateway for this execution. The companion receives only its local endpoint. */
export async function openPiPaseoBrowser(
	session: NativeSessionOptions,
	readCapability: () => BrowserCapabilityAvailableV1 | undefined,
	authorize: RuntimeExternalActionAuthorizer | undefined,
) {
	const context = session.browser;
	const execute = context?.executeTool;
	const record = session.recordOperationFact;
	const capability = readCapability();
	const executionId = session.executionId;
	if (
		!context ||
		!execute ||
		!record ||
		!authorize ||
		!executionId ||
		!capability ||
		context.capabilityVersion !== capability.capabilityVersion ||
		context.binding.imageDigest.split("@").at(-1) !==
			capability.provenance.imageDigest
	) {
		throw new Error("RUNTIME_BROWSER_MCP_UNAVAILABLE");
	}
	const operations = piPaseoBrowserOperations.filter(
		(op) =>
			capability.operations.includes(op) &&
			(op !== "files" || session.browserFiles !== undefined) &&
			(op !== "handoff" ||
				!!(
					capability.policy.allowUserHandoff &&
					context.handoff?.runtime &&
					context.handoff.currentPage &&
					context.handoff.page &&
					session.recordBrowserEvent
				)),
	);
	if (!operations.length) throw new Error("RUNTIME_BROWSER_MCP_UNAVAILABLE");
	const effects =
		capability.operations.includes("side_effects") &&
		!!session.recordBrowserEvent &&
		!!session.waitForBrowserDecision;
	const assertCurrent = () => {
		context.assertReleaseCurrent?.();
		const current = readCapability();
		if (
			!current ||
			context.isCurrent?.() === false ||
			current.capabilityVersion !== capability.capabilityVersion ||
			!isDeepStrictEqual(current.provenance, capability.provenance) ||
			!isDeepStrictEqual(current.policy, capability.policy) ||
			(effects && !current.operations.includes("side_effects")) ||
			!operations.every((op) => current.operations.includes(op))
		)
			throw new Error("RUNTIME_BROWSER_MCP_UNAVAILABLE");
	};

	// A Playwright gesture that is already waiting for its target must finish before
	// the owner sees a takeover request. New agent operations cannot join this drain.
	const activeOperations = new Set<Promise<void>>();
	let enteringHandoff = false;
	type ToolFact = Extract<RuntimeOperationFactV2, { kind: "tool" }>;
	const runTool = async <T>(
		fact: Pick<ToolFact, "toolId" | "operationRef" | "attemptRef" | "browser">,
		signal: AbortSignal,
		dispatch: (revalidate: () => void) => Promise<{
			value: T;
			phase: "completed" | "failed";
			failureCode?: ToolFact["failureCode"];
			controlReceipt?: true;
		}>,
	): Promise<T> => {
		signal.throwIfAborted();
		assertCurrent();
		const base = { ...fact, kind: "tool" as const };
		await record({ ...base, phase: "intent" });
		let dispatched = false;
		let requestedHandoff = false;
		let release: (() => void) | undefined;
		let running: Promise<void> | undefined;
		let startedAt: string | undefined;
		try {
			const grant = await authorize({
				kind: "tool",
				nativeSessionRef: session.runtimeSessionRef,
				runtimeOperationId: executionId,
				executionId,
				operationRef: fact.operationRef,
				attemptRef: fact.attemptRef,
				toolId: fact.toolId,
			});
			const revalidateGrant = grant?.revalidate?.bind(grant);
			if (!revalidateGrant) throw new Error("RUNTIME_AUTHORIZATION_DENIED");
			revalidateGrant();
			startedAt = new Date().toISOString();
			await record({ ...base, phase: "started", startedAt });
			signal.throwIfAborted();
			assertCurrent();
			revalidateGrant();
			context.handoff?.controller.assertAgentAccess();
			if (enteringHandoff) throw new Error("BROWSER_HANDOFF_AGENT_PAUSED");
			if (fact.toolId === "browser:browser_handoff") {
				enteringHandoff = true;
				requestedHandoff = true;
				await Promise.all(activeOperations);
				signal.throwIfAborted();
				assertCurrent();
				revalidateGrant();
			} else {
				running = new Promise<void>((resolve) => {
					release = resolve;
				});
				activeOperations.add(running);
			}
			dispatched = true;
			const result = await dispatch(() => {
				signal.throwIfAborted();
				assertCurrent();
				revalidateGrant();
				if (fact.toolId !== "browser:browser_handoff")
					context.handoff?.controller.assertAgentAccess();
			});
			signal.throwIfAborted();
			revalidateGrant();
			// Returning an existing control result needs the original Session binding.
			if (result.controlReceipt) {
				if (context.isCurrent?.() === false)
					throw new Error("RUNTIME_BROWSER_MCP_UNAVAILABLE");
			} else assertCurrent();
			context.handoff?.controller.assertAgentAccess();
			await record({
				...base,
				phase: result.phase,
				startedAt,
				finishedAt: new Date().toISOString(),
				...(result.phase === "failed"
					? { failureCode: result.failureCode ?? "operation_failed" }
					: {}),
			});
			return result.value;
		} catch (error) {
			try {
				await record({
					...base,
					phase: dispatched ? "unknown" : "failed",
					...(startedAt ? { startedAt } : {}),
					finishedAt: new Date().toISOString(),
					failureCode: dispatched ? "recovery_unconfirmed" : "operation_failed",
				});
			} finally {
				if (dispatched) await session.markUnknown?.();
			}
			throw error;
		} finally {
			if (requestedHandoff) enteringHandoff = false;
			if (running) activeOperations.delete(running);
			release?.();
		}
	};
	const gateway = await createBrowserMcpGatewayV1({
		capability: { ...capability, operations },
		executionId,
		async writeReport(args, signal) {
			const path = await runTool(
				{
					toolId: "workspace:write_report",
					operationRef: randomUUID(),
					attemptRef: randomUUID(),
				},
				signal,
				async (revalidate) => {
					let publishing = false;
					try {
						const path = await writeWorkspaceReport(session.cwd, args, () => {
							revalidate();
							publishing = true;
						});
						return { value: path, phase: path ? "completed" : "failed" };
					} catch (error) {
						const code = (error as NodeJS.ErrnoException).code;
						if (
							!publishing ||
							code === "EEXIST" ||
							code === "ENOSPC" ||
							code === "EDQUOT"
						)
							return { value: undefined, phase: "failed" };
						throw error;
					}
				},
			);
			if (!path) throw new Error("RUNTIME_WORKSPACE_ACCESS_DENIED");
			return path;
		},
		context: {
			...context,
			executeTool: (request, signal) => {
				const { operationRef, attemptRef, actionId, binding } = request;
				// Bind the observed target classification before intent. Live dispatch checks the control again.
				const browser = {
					actionId,
					capabilityVersion: binding.capabilityVersion,
					pageRevision: binding.pageRevision,
					sessionGeneration: binding.sessionGeneration,
					resourceFence: binding.resourceFence,
					workloadRevision: binding.workloadRevision,
					imageDigest: binding.imageDigest,
					sideEffect:
						(request.tool === "browser_files" &&
							request.arguments.kind === "upload") ||
						(request.tool === "browser_interact" &&
							(context.observedSideEffect?.(request) ?? true)),
				};
				// The native call prepares a preview. The user's command owns the original submission attempt.
				const preview = browser.sideEffect && effects;
				return runTool<RuntimeBrowserToolExecutionResultV1>(
					{
						operationRef: preview ? randomUUID() : operationRef,
						attemptRef: preview ? randomUUID() : attemptRef,
						toolId: preview
							? "browser:prepare_submission"
							: `browser:${request.tool}`,
						...(preview ? {} : { browser }),
					},
					signal,
					async (revalidate) => {
						if (request.tool === "browser_handoff") {
							const handoff = context.handoff;
							const runtime = handoff?.runtime?.();
							const reason = request.arguments.reason;
							if (
								!handoff ||
								!runtime ||
								!session.recordBrowserEvent ||
								(reason !== "login" &&
									reason !== "mfa" &&
									reason !== "captcha" &&
									reason !== "human_judgment") ||
								runtime.pageRevision !== binding.pageRevision
							)
								throw new Error("BROWSER_HANDOFF_UNAVAILABLE");
							const record = handoff.controller.request(reason, runtime);
							try {
								await session.recordBrowserEvent({
									type: "browser.handoff",
									payload: {
										handoffId: record.handoffId,
										status: "requested",
										reason,
										requestedAt: record.requestedAt,
										expiresAt: record.expiresAt,
										binding: {
											...binding,
											subjectId: runtime.subjectId,
											capabilityRevision: runtime.capabilityVersion,
										},
									},
								});
								await handoff.controller.waitForReturn(
									record.handoffId,
									signal,
								);
								const page = handoff.currentPage?.();
								if (!page)
									throw new Error("BROWSER_HANDOFF_PAGE_REVISION_STALE");
								return {
									controlReceipt: true,
									value: {
										actionId,
										operationRef,
										attemptRef,
										binding,
										phase: "completed" as const,
										success: true,
										contentItems: [
											{
												type: "inputText" as const,
												text: JSON.stringify({ status: "completed", page }),
											},
										],
									},
									phase: "completed",
								};
							} catch (error) {
								handoff.controller.revoke();
								throw error;
							} finally {
								handoff.clearFrame?.();
							}
						}
						if (browser.sideEffect && !effects)
							return {
								value: {
									actionId,
									operationRef,
									attemptRef,
									binding,
									phase: "failed" as const,
									contentItems: [],
									success: false,
									failureCode: "BROWSER_SIDE_EFFECTS_UNAVAILABLE",
								},
								phase: "failed",
								failureCode: "authorization_denied",
							};
						const result = await execute(
							request,
							signal,
							revalidate,
							session.browserFiles,
						);
						if (
							result.actionId !== actionId ||
							result.operationRef !== operationRef ||
							result.attemptRef !== attemptRef ||
							!isDeepStrictEqual(result.binding, binding) ||
							result.phase === "unknown"
						)
							throw new Error("RUNTIME_ACCEPTANCE_UNKNOWN");
						if (
							result.confirmation &&
							session.recordBrowserEvent &&
							session.waitForBrowserDecision &&
							effects
						) {
							revalidate();
							const decision = await session.waitForBrowserDecision(
								result.confirmation,
								signal,
							);
							if (decision.phase === "unknown")
								return {
									controlReceipt: true,
									phase: "completed",
									value: {
										...result,
										confirmation: undefined,
										phase: "failed" as const,
										success: false,
										failureCode: "BROWSER_ORIGINAL_SUBMISSION_UNCONFIRMED",
										contentItems: [
											{
												type: "inputText" as const,
												text: "原网页提交待核实。请勿重新提交。",
											},
										],
									},
								};
							const success =
								decision.phase === "completed" && !decision.failureCode;
							const message = decision.fileSelectedLocally
								? "文件已选入当前表单。请观察页面，并在提交表单前请求用户确认。"
								: "网页提交已核实";
							return {
								controlReceipt: true,
								phase: "completed",
								value: {
									...result,
									confirmation: undefined,
									phase: success ? ("completed" as const) : ("failed" as const),
									success,
									failureCode: decision.failureCode,
									contentItems: [
										{
											type: "inputText" as const,
											text: success ? message : "网页提交已取消或未执行",
										},
									],
								},
							};
						}
						return {
							value: result,
							phase: result.phase,
							...(result.failureCode?.startsWith("BROWSER_SIDE_EFFECT") ||
							result.failureCode === "BROWSER_ACTION_AUTHORIZATION_REQUIRED"
								? { failureCode: "authorization_denied" as const }
								: {}),
						};
					},
				);
			},
		},
	});
	const permit: PiPaseoBrowserPermit = {
		port: Number(new URL(gateway.server.url).port),
		token: gateway.server.headers[0].value.slice("Bearer ".length),
		operations,
	};
	let closing: Promise<void> | undefined;
	return {
		permit,
		close: () => (closing ??= gateway.close().finally(() => context.close?.())),
	};
}
