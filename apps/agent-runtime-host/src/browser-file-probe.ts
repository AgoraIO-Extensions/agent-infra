import { createHash } from "node:crypto";
import type {
	BrowserObservationV1,
	BrowserSessionControllerV1,
} from "@agent-infra/agent-runtime";

const sample = "browser file probe";
export const probeDownloadPath = "/.agent-infra-browser-probe-download";
export const probeDownloadBytes = Buffer.from("browser probe download\n");
export const probeFileControls = `<form method="post" action="/.agent-infra-browser-probe-upload" enctype="multipart/form-data"><input type="file" name="sample" aria-label="Select probe file" onchange="this.files[0].text().then(value => document.querySelector('output').textContent=value)"></form><output></output><a href="${probeDownloadPath}">Download probe file</a>`;

export async function probeBrowserFiles(
	session: BrowserSessionControllerV1,
	observation: BrowserObservationV1,
	signal: AbortSignal,
) {
	const upload = observation.elements.find(
		(element) => element.name === "Select probe file",
	);
	const download = observation.elements.find(
		(element) => element.name === "Download probe file",
	);
	if (!upload || !download) return false;
	const bytes = Buffer.from(sample);
	const uploadAction = {
		kind: "upload" as const,
		page: observation.page,
		target: upload,
		actionId: "probe-upload",
		idempotencyKey: "probe-upload",
		operationRef: "probe-upload",
		attemptRef: "probe-upload-attempt",
		authorization: {
			subjectId: "browser-probe",
			agentId: "browser-probe",
			conversationId: "browser-probe",
			executionId: "browser-probe",
		},
		file: {
			descriptor: {
				name: "sample.txt",
				mediaType: "text/plain",
				sizeBytes: bytes.length,
				sha256: createHash("sha256").update(bytes).digest("hex"),
			},
			bytes,
		},
	};
	let selected = await session.act(uploadAction, signal);
	if (selected.confirmation)
		selected = await session.act(
			{ ...uploadAction, confirmation: selected.confirmation },
			signal,
		);
	if (
		selected.status !== "completed" ||
		!(await session.observe(selected.page)).text.includes(sample)
	)
		return false;
	const downloaded = await session.act(
		{
			kind: "download",
			page: observation.page,
			target: download,
			operationRef: "probe-download",
			attemptRef: "probe-download-attempt",
		},
		signal,
	);
	if (
		downloaded.status !== "completed" ||
		downloaded.artifact?.kind !== "download" ||
		!Buffer.from(downloaded.artifact.bytes).equals(probeDownloadBytes)
	)
		return false;
	const screenshot = await session.act(
		{
			kind: "screenshot",
			page: downloaded.page,
			operationRef: "probe-screenshot",
			attemptRef: "probe-screenshot-attempt",
		},
		signal,
	);
	return (
		screenshot.status === "completed" &&
		screenshot.artifact?.kind === "screenshot" &&
		screenshot.artifact.descriptor.mediaType === "image/png" &&
		Buffer.from(screenshot.artifact.bytes.subarray(0, 8)).equals(
			Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		)
	);
}
