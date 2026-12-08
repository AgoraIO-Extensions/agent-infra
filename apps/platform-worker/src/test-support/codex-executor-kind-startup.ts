import { runtimeHostStartupReasonsV1 } from "../../../agent-runtime-host/src/startup-diagnostics.js";

const hostStartupCodes = new Set([
	"RUNTIME_CONFIGURATION_INVALID",
	"RUNTIME_CODEX_PROVENANCE_MISMATCH",
	"RUNTIME_FILE_EXCHANGE_CONFIGURATION_INVALID",
	"RUNTIME_PROCESS_PROTECTION_INVALID",
	"RUNTIME_STARTUP_FAILED",
	...runtimeHostStartupReasonsV1,
]);

export function readKindRuntimeStartup(output: string) {
	const failures: { code: string; reason?: string }[] = [];
	let ready = false;
	for (const line of output.split("\n")) {
		try {
			const entry: unknown = JSON.parse(line);
			if (
				entry === null ||
				typeof entry !== "object" ||
				!("service" in entry) ||
				entry.service !== "agent-runtime-host"
			)
				continue;
			if ("status" in entry && entry.status === "ready") ready = true;
			if (
				!("code" in entry) ||
				typeof entry.code !== "string" ||
				!hostStartupCodes.has(entry.code)
			)
				continue;
			const reason =
				"reason" in entry &&
				typeof entry.reason === "string" &&
				runtimeHostStartupReasonsV1.has(entry.reason)
					? entry.reason
					: "unclassified";
			failures.push(
				entry.code === "RUNTIME_STARTUP_FAILED"
					? { code: entry.code, reason }
					: { code: entry.code },
			);
		} catch {
			// Container output may include unrelated lines. Keep only admitted fields.
		}
	}
	return { ready, failures };
}

export function classifyKindReadinessFailure(message: string) {
	if (!message.startsWith("Readiness probe failed:")) return undefined;
	const code = /HTTP probe failed with statuscode: ([1-5]\d{2})\b/.exec(
		message,
	)?.[1];
	if (code) return `http-${code}`;
	if (message.includes("connection refused")) return "connection-refused";
	if (/timeout|timed out|deadline exceeded/i.test(message)) return "timeout";
	return "other";
}

export const kindRuntimeLoopbackProbe = `
const { get } = require("node:http");
let receivedHeaders = false;
const request = get("http://127.0.0.1:3003/healthz", {
	signal: AbortSignal.timeout(2_000),
}, (response) => {
	receivedHeaders = true;
	response.destroy();
	process.stdout.write("http-" + response.statusCode);
});
request.once("error", ({ code }) => {
	if (receivedHeaders) return;
	process.stdout.write(
		code === "ECONNREFUSED" ? "connection-refused" :
		code === "ABORT_ERR" ? "timeout" : "connection-error",
	);
});
`;

export function readKindLoopbackHealth(output: string) {
	const value = output.trim();
	if (
		/^http-[1-5]\d{2}$/.test(value) ||
		["connection-refused", "timeout", "connection-error"].includes(value)
	)
		return value;
	return "unavailable";
}
