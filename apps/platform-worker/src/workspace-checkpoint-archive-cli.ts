import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import {
	collectWorkspaceCheckpoint,
	WorkspaceCheckpointWriter,
} from "@agent-infra/agent-runtime/workspace-checkpoint";
import { WorkspaceCheckpointOperationIdV1Schema } from "@agent-infra/contracts/files";

async function main() {
	const operationId = WorkspaceCheckpointOperationIdV1Schema.parse(
		process.env.PLATFORM_CHECKPOINT_OPERATION,
	);
	const sessionId = process.env.PLATFORM_CHECKPOINT_SESSION;
	const configuredOrigin = process.env.PLATFORM_CHECKPOINT_ORIGIN;
	if (!configuredOrigin || !sessionId)
		throw new Error("WORKSPACE_ARCHIVE_CONFIGURATION_INVALID");
	const origin = new URL(configuredOrigin);
	if (
		!["https:", "http:"].includes(origin.protocol) ||
		origin.username ||
		origin.password ||
		origin.search ||
		origin.hash ||
		origin.pathname !== "/"
	)
		throw new Error("WORKSPACE_ARCHIVE_CONFIGURATION_INVALID");
	const archivePodUid = WorkspaceCheckpointOperationIdV1Schema.parse(
		process.env.PLATFORM_CHECKPOINT_POD_UID,
	);
	const serviceToken = await readFile("/archive-credentials/token", "utf8");
	// A mounted claim name alone is insufficient. The same confirm operation
	// returns 404 until the Worker binds this mounted Pod to the original UID.
	const check = `${origin.origin}/internal/v1/files/conversations/${encodeURIComponent(sessionId)}/checkpoints/archive/confirm`;
	const cutoff = Date.now() + 180_000;
	for (;;) {
		const response = await fetch(check, {
			method: "POST",
			credentials: "omit",
			redirect: "error",
			headers: {
				authorization: `Bearer ${serviceToken}`,
				"x-platform-checkpoint-operation": operationId,
				"x-platform-archive-pod-uid": archivePodUid,
			},
			signal: AbortSignal.timeout(10_000),
		});
		await response.body?.cancel();
		if (response.status === 200 || response.status === 409) break;
		if (response.status !== 404 || Date.now() >= cutoff)
			throw new Error("WORKSPACE_ARCHIVE_UNCONFIRMED");
		await delay(2000);
	}
	const workspace = "/archive-source";
	const agentId = process.env.PLATFORM_CHECKPOINT_AGENT;
	const generation = Number(process.env.PLATFORM_CHECKPOINT_GENERATION);
	if (!agentId || !Number.isSafeInteger(generation) || generation < 1)
		throw new Error("WORKSPACE_ARCHIVE_CONFIGURATION_INVALID");
	const candidate = await collectWorkspaceCheckpoint(workspace);
	if (!candidate.entries.has("runtime/host.json"))
		throw new Error("WORKSPACE_ARCHIVE_SOURCE_UNAVAILABLE");
	// Read the stopped Host's durable ownership before publishing a copy.
	const hostFile = await open(
		`${candidate.workspace}/runtime/host.json`,
		constants.O_RDONLY | constants.O_NOFOLLOW,
	);
	try {
		const info = await hostFile.stat();
		if (!info.isFile() || info.size > 32 * 1024 ** 2)
			throw new Error("WORKSPACE_ARCHIVE_SOURCE_UNAVAILABLE");
		const host = JSON.parse(await hostFile.readFile("utf8"));
		const sessions = Object.values(host.sessions ?? {}) as {
			agentId?: string;
			conversationId?: string;
			sessionGeneration?: number;
			nativeSessionRef?: string;
		}[];
		if (
			host.schemaVersion !== 1 ||
			!sessions.some((row) => row.sessionGeneration === generation) ||
			sessions.some(
				(row) => row.agentId !== agentId || row.conversationId !== sessionId,
			) ||
			(sessions.some((row) => row.nativeSessionRef) &&
				!candidate.entries.has("runtime/pi-driver"))
		)
			throw new Error("WORKSPACE_ARCHIVE_SOURCE_UNAVAILABLE");
	} finally {
		await hostFile.close();
	}
	const writer = new WorkspaceCheckpointWriter({
		workspace,
		staging: "/archive-scratch",
		origin: origin.origin,
		serviceToken,
		archivePodUid,
		sessionId,
	});
	await writer.initialize(0);
	const result = await writer.save("archive", {
		operationId,
		sequence: 1,
		baseSequence: 0,
	});
	if (result.outcome !== "saved")
		throw new Error("WORKSPACE_ARCHIVE_UNCONFIRMED");
}

main().catch(() => {
	process.stderr.write("WORKSPACE_ARCHIVE_UNCONFIRMED\n");
	process.exitCode = 1;
});
