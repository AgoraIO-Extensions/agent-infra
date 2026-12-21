import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";

const directory = "/opt/paseo/stdio";
export const paseoStdioRelayCommand = "/usr/local/bin/node";
export const paseoStdioRelayPath = `${directory}/relay.mjs`;
const protection = `${directory}/protection.mjs`;
const receipt = `${directory}/build.json`;

function invalid() {
	return new Error("RUNTIME_PASEO_STDIO_INSTALLATION_INVALID");
}

const sha256 = (bytes: Buffer) =>
	createHash("sha256").update(bytes).digest("hex");

async function readImmutable(file: string, maximumSize: number) {
	const stat = await lstat(file);
	if (
		!stat.isFile() ||
		stat.uid !== 0 ||
		stat.gid !== 0 ||
		stat.mode !== 0o100444 ||
		stat.nlink !== 1 ||
		stat.size > maximumSize
	) {
		throw invalid();
	}
	return readFile(file);
}

export async function verifyPaseoStdioRelay(sourceRevision: string) {
	for (const path of ["/", "/opt", "/opt/paseo", directory]) {
		const stat = await lstat(path);
		if (
			!stat.isDirectory() ||
			stat.uid !== 0 ||
			(stat.mode & 0o023) !== 0o001
		) {
			throw invalid();
		}
	}
	const build: unknown = JSON.parse(
		(await readImmutable(receipt, 256)).toString("utf8"),
	);
	if (
		typeof build !== "object" ||
		build === null ||
		!("schemaVersion" in build) ||
		!("sourceRevision" in build) ||
		!("sha256" in build) ||
		!("protectionSha256" in build) ||
		build.schemaVersion !== 1 ||
		typeof sourceRevision !== "string" ||
		!/^[a-f0-9]{40}$/.test(sourceRevision) ||
		sourceRevision === "0".repeat(40) ||
		build.sourceRevision !== sourceRevision ||
		build.sha256 !== sha256(await readImmutable(paseoStdioRelayPath, 16_384)) ||
		build.protectionSha256 !== sha256(await readImmutable(protection, 16_384))
	) {
		throw invalid();
	}
	return paseoStdioRelayPath;
}
