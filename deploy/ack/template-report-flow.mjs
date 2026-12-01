import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const sha = (value) => createHash("sha256").update(value).digest("hex");

/** Signed requests and the model credential stay in the dedicated sender. */
export async function runTemplateReport({ executionId, marker }, station) {
	const reject = "SDK_REPORT_UNCONFIRMED";
	assert.match(marker, /^report-[a-f0-9-]{36}$/);
	const bytes = Buffer.from(marker);
	const hash = sha(bytes);
	const before = await station.observeHost();
	await station.probe(before);
	const accepted = await station.submit({
		text: `Call the authorized write_report tool exactly once with path report.txt and content ${marker}. After it succeeds, reply [Report](sandbox:report.txt).`,
		attachments: [],
	});
	assert(
		accepted.operationId === executionId &&
			accepted.result.outcome === "accepted" &&
			accepted.hostSessionRef,
		reject,
	);
	const events = await station.events(accepted);
	assert(
		events.length && events.every((event) => event.executionId === executionId),
		reject,
	);
	assert(
		events.at(-1).type === "completed" &&
			events.at(-1).payload.status === "completed",
		reject,
	);
	const files = events.filter((event) => event.type === "file");
	assert(
		files.length === 1 && files[0].cursor && files[0].schemaVersion === 2,
		reject,
	);
	const file = files[0].payload;
	assert(
		file.fileId &&
			file.workspaceReference === "report.txt" &&
			file.name === "report.txt" &&
			file.mimeType === "text/plain" &&
			file.sizeBytes === bytes.length,
		reject,
	);
	for (const tool of [
		"workspace:write_report",
		"workspace.publish_result_file",
	]) {
		assert.deepEqual(
			events
				.filter(
					(e) =>
						e.type === "operation" &&
						e.payload.kind === "tool" &&
						e.payload.toolId === tool,
				)
				.map((e) => e.payload.phase),
			["intent", "started", "completed"],
			reject,
		);
	}
	assert(
		events
			.filter((e) => e.type === "text")
			.map((e) => e.payload.delta)
			.join("")
			.includes("[Report](sandbox:report.txt)"),
		reject,
	);
	const originalFile = await station.file(accepted, file);
	assert(
		originalFile.sha256 === hash &&
			originalFile.fileId === file.fileId &&
			originalFile.exchangeResult === 1 &&
			originalFile.contentWrite === 1 &&
			originalFile.complete === 1 &&
			originalFile.violations === 0 &&
			originalFile.modelOperationCount > 0,
		reject,
	);
	await station.restartHost(before);
	const restart = await station.verifyRestart(
		before,
		await station.observeHost(),
	);
	const recovered = await station.events(accepted, { reason: "recovery" });
	assert.deepEqual(recovered, events, reject);
	assert.deepEqual(await station.file(accepted, file), originalFile, reject);
	return {
		executionId,
		hostSessionRefSha256: sha(accepted.hostSessionRef),
		fileId: file.fileId,
		fileSha256: hash,
		eventCursorSha256: sha(files[0].cursor),
		eventsSha256: sha(JSON.stringify(events)),
		restart,
	};
}
