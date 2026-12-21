import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";

const directory = "/opt/paseo/stdio";
export const paseoStdioRelayCommand = "/usr/local/bin/node";
export const paseoStdioRelayPath = `${directory}/relay.mjs`;
export const paseoP3Launcher = "/usr/bin/env";
export const paseoP3RelayPath = `${directory}/p3-relay.mjs`;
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

async function verifyDirectory() {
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
}

function validRevision(sourceRevision: string) {
	return typeof sourceRevision === "string" && /^[a-f0-9]{40}$/.test(sourceRevision) && sourceRevision !== "0".repeat(40);
}

export async function verifyPaseoStdioRelay(sourceRevision: string) {
	await verifyDirectory();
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
		!validRevision(sourceRevision) ||
		build.sourceRevision !== sourceRevision ||
		build.sha256 !== sha256(await readImmutable(paseoStdioRelayPath, 16_384)) ||
		build.protectionSha256 !== sha256(await readImmutable(protection, 16_384))
	) {
		throw invalid();
	}
	return paseoStdioRelayPath;
}

export async function verifyPaseoP3StdioRelay(sourceRevision: string) {
	await verifyDirectory();
	for (const path of ["/usr", "/usr/bin"]) {
		const stat = await lstat(path);
		if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o022) !== 0)
			throw invalid();
	}
	const launcher = await lstat(paseoP3Launcher);
	if (!launcher.isFile() || launcher.uid !== 0 || launcher.gid !== 0 ||
		launcher.mode !== 0o100755 || launcher.size > 262_144)
		throw invalid();
	const build: unknown = JSON.parse((await readImmutable(`${directory}/p3-build.json`, 384)).toString("utf8"));
	if (typeof build !== "object" || build === null ||
		!("schemaVersion" in build) || build.schemaVersion !== 1 ||
		!("sourceRevision" in build) || !validRevision(sourceRevision) || build.sourceRevision !== sourceRevision ||
		!("relaySha256" in build) || build.relaySha256 !== sha256(await readImmutable(paseoP3RelayPath, 16_384)) ||
		!("protectionSha256" in build) || build.protectionSha256 !== sha256(await readImmutable(protection, 16_384)) ||
		!("launcherSha256" in build) || build.launcherSha256 !== sha256(await readFile(paseoP3Launcher)))
		throw invalid();
	return paseoP3RelayPath;
}
