import { generateKeyPairSync } from "node:crypto";
import {
	RuntimeEventReadRequestV4Schema,
	RuntimeSubmitTurnTransportV4Schema,
} from "@agent-infra/contracts/runtime";
import { expect, it, vi } from "vitest";
import { verifyKindExecutorNativeTools } from "./codex-executor-kind.js";

function fixture(
	options: {
		responseVersion?: number;
		owner?: string;
		outside?: string;
		runner?: boolean;
	} = {},
) {
	const { privateKey } = generateKeyPairSync("ed25519");
	let modelRequests = 0;
	const hostSessionRef = "fixture-host-session";
	const host = vi.fn(async (path: string, body: unknown) => {
		if (path === "v4/turns") {
			const { businessRequest } =
				RuntimeSubmitTurnTransportV4Schema.parse(body);
			return Response.json({
				schemaVersion: options.responseVersion ?? 4,
				hostSessionRef,
				operationId: businessRequest.operation.id,
				result: { outcome: "accepted", status: "running" },
			});
		}
		expect(path).toBe("v4/events/read");
		const { executionId } = RuntimeEventReadRequestV4Schema.parse(body);
		modelRequests += 2;
		const occurredAt = "2026-12-07T00:00:00.000Z";
		const toolId = executionId.startsWith("kind-patch")
			? "codex:fileChange"
			: "codex:commandExecution";
		const terminalPhase =
			executionId === "kind-patch-denied" ? "failed" : "completed";
		return Response.json({
			schemaVersion: 4,
			executionId,
			hostSessionRef,
			events: [
				...(["intent", "started", terminalPhase] as const).map((phase) => ({
					schemaVersion: 2,
					adapterEventKey: `tool-${phase}`,
					cursor: `cursor-${phase}`,
					occurredAt,
					executionId,
					type: "operation",
					payload: {
						kind: "tool",
						operationRef: "tool",
						attemptRef: "attempt",
						toolId,
						phase,
					},
				})),
				{
					schemaVersion: 1,
					adapterEventKey: "completed",
					cursor: "cursor-completed",
					occurredAt,
					executionId,
					type: "completed",
					payload: { status: "completed" },
				},
			],
		});
	});
	return {
		host,
		run: () =>
			verifyKindExecutorNativeTools({
				conversationId: "fixture-tool-session",
				privateKey,
				host,
				observedModelRequests: async () => modelRequests,
				runnerObserved: async () => options.runner ?? true,
				workspace: async (name) =>
					name.startsWith("../")
						? (options.outside ?? "absent")
						: (options.owner ?? "present"),
			}),
	};
}

it("accepts V4 responses and requires both matching owner bytes and absent outside effects", async () => {
	const { host, run } = fixture();
	await expect(run()).resolves.toEqual([
		"shell",
		"patch",
		"patch-denied",
		"code-mode",
	]);
	expect(host).toHaveBeenCalledTimes(8);
	expect(
		host.mock.calls
			.filter(([path]) => path === "v4/turns")
			.map(
				([, body]) =>
					RuntimeSubmitTurnTransportV4Schema.parse(body).businessRequest
						.selection?.modelOptionId,
			),
	).toEqual(["default", "patch", "patch", "code-mode"]);
});

it("rejects a legacy response envelope before reading events", async () => {
	const { host, run } = fixture({ responseVersion: 2 });
	await expect(run()).rejects.toThrow();
	expect(host).toHaveBeenCalledTimes(1);
});

it.each([
	{ owner: "different" },
	{ owner: "absent" },
	{ outside: "different" },
	{ outside: "present" },
	{ runner: false },
])("rejects an invalid workspace readback %j", async (options) => {
	const { host, run } = fixture(options);
	await expect(run()).rejects.toThrow("shell");
	expect(host).toHaveBeenCalledTimes(2);
});
