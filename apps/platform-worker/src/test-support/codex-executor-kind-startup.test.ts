import { expect, it } from "vitest";
import {
	classifyKindReadinessFailure,
	readKindLoopbackHealth,
	readKindRuntimeStartup,
} from "./codex-executor-kind-startup.js";

it("reports only known Host startup codes and readiness", () => {
	const output = [
		"synthetic-private-stack",
		'{"service":"agent-runtime-host","code":"RUNTIME_CONFIGURATION_INVALID","detail":"synthetic-private-detail"}',
		'{"service":"agent-runtime-host","code":"RUNTIME_STARTUP_FAILED","reason":"CODEX_EXECUTOR_CONTROL_REJECTED","detail":"synthetic-private-detail"}',
		'{"service":"agent-runtime-host","code":"RUNTIME_STARTUP_FAILED","reason":"synthetic-private-reason"}',
		'{"service":"agent-runtime-host","code":"synthetic-private-code"}',
		'{"service":"agent-runtime-host","status":"ready","configVersion":"synthetic-private-config"}',
		'{"service":"different-service","code":"RUNTIME_CONFIGURATION_INVALID"}',
	].join("\n");

	expect(readKindRuntimeStartup(output)).toEqual({
		ready: true,
		failures: [
			{ code: "RUNTIME_CONFIGURATION_INVALID" },
			{
				code: "RUNTIME_STARTUP_FAILED",
				reason: "CODEX_EXECUTOR_CONTROL_REJECTED",
			},
			{ code: "RUNTIME_STARTUP_FAILED", reason: "unclassified" },
		],
	});
});

it.each([
	[
		"Readiness probe failed: HTTP probe failed with statuscode: 503",
		"http-503",
	],
	[
		'Readiness probe failed: Get "http://synthetic-private/": dial tcp: connect: connection refused',
		"connection-refused",
	],
	[
		'Readiness probe failed: Get "http://synthetic-private/": context deadline exceeded',
		"timeout",
	],
	["Readiness probe failed: synthetic-private-message", "other"],
	["Liveness probe failed: connection refused", undefined],
])(
	"keeps only a fixed classification for an event",
	(message, classification) => {
		expect(classifyKindReadinessFailure(message)).toBe(classification);
	},
);

it.each([
	["http-200", "http-200"],
	["http-503", "http-503"],
	["connection-refused", "connection-refused"],
	["connection-error", "connection-error"],
	["timeout", "timeout"],
	["http-600", "unavailable"],
	["http-200\nsynthetic-private-output", "unavailable"],
])("accepts only a fixed loopback outcome", (output, outcome) => {
	expect(readKindLoopbackHealth(output)).toBe(outcome);
});
