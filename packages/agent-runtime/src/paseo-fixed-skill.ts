import { createHash } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { access, lstat, open, readdir } from "node:fs/promises";
import { getgid, getuid } from "node:process";
import { isDeepStrictEqual } from "node:util";
import claude from "./claude-release.json" with { type: "json" };
import codex from "./codex-release.json" with { type: "json" };
import opencode from "./opencode-release.json" with { type: "json" };
import manifest from "./paseo-fixed-skill.manifest.json" with { type: "json" };
import pi from "./pi-release.json" with { type: "json" };

const root = "/opt/agent-infra-paseo-skills";
const packageRoot = `${root}/${manifest.name}`;
const entryPath = `${packageRoot}/SKILL.md`;
const releaseVersions = {
	codex: codex.provenance.codexVersion,
	claude: claude.nativeVersion,
	opencode: opencode.nativeVersion,
	pi: pi.nativeVersion,
};
const sha256 = (bytes: Buffer | string) =>
	createHash("sha256").update(bytes).digest("hex");

// Pin the raw reviewed manifest independently of the image's build receipt.
const reviewedManifest = {
	sizeBytes: 637,
	sha256: "0a03e4dd889759bd23e449fbb3665c328715c6591a19ea16691042536d6627e8",
};

function requireValid(condition: unknown): asserts condition {
	if (!condition) throw new Error();
}

async function requireUnwritable(path: string) {
	try {
		await access(path, constants.W_OK);
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code === "EACCES" || code === "EROFS") return;
		throw error;
	}
	throw new Error();
}

async function requireProtectedDirectory(path: string, exact: boolean) {
	const stat = await lstat(path);
	requireValid(
		stat.isDirectory() &&
			stat.uid === 0 &&
			stat.gid === 0 &&
			(exact ? (stat.mode & 0o7777) === 0o555 : (stat.mode & 0o7022) === 0),
	);
	await requireUnwritable(path);
}

async function readProtectedFile(path: string, expectedSize: number) {
	const listed = await lstat(path, { bigint: true });
	requireValid(
		listed.isFile() &&
			listed.uid === 0n &&
			listed.gid === 0n &&
			listed.mode === 0o100444n &&
			listed.nlink === 1n &&
			listed.size === BigInt(expectedSize),
	);
	await requireUnwritable(path);

	const handle = await open(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		// Match the opened inode before reading, then check that the name and bytes
		// still refer to that inode.
		const matches = (stat: BigIntStats) =>
			stat.dev === listed.dev &&
			stat.ino === listed.ino &&
			stat.mode === listed.mode &&
			stat.nlink === listed.nlink &&
			stat.uid === listed.uid &&
			stat.gid === listed.gid &&
			stat.size === listed.size &&
			stat.mtimeNs === listed.mtimeNs &&
			stat.ctimeNs === listed.ctimeNs;
		requireValid(matches(await handle.stat({ bigint: true })));
		const bytes = Buffer.alloc(expectedSize + 1);
		let length = 0;
		while (length < bytes.length) {
			const { bytesRead } = await handle.read(
				bytes,
				length,
				bytes.length - length,
				length,
			);
			if (bytesRead === 0) break;
			length += bytesRead;
		}
		requireValid(
			length === expectedSize &&
				matches(await handle.stat({ bigint: true })) &&
				matches(await lstat(path, { bigint: true })),
		);
		return bytes.subarray(0, length);
	} finally {
		await handle.close();
	}
}

/** Only a selected, protected Paseo binding may consume this installation descriptor. */
export async function verifyPaseoFixedSkill(
	template: keyof typeof releaseVersions,
	sourceRevision: string,
) {
	try {
		requireValid(getuid?.() === 1000 && getgid?.() === 1000);
		requireValid(
			Object.hasOwn(releaseVersions, template) &&
				isDeepStrictEqual(manifest.runtimes, releaseVersions),
		);
		requireValid(
			typeof sourceRevision === "string" &&
				/^[a-f0-9]{40}$/.test(sourceRevision) &&
				sourceRevision !== "0".repeat(40),
		);

		await requireProtectedDirectory("/", false);
		await requireProtectedDirectory("/opt", false);
		await requireProtectedDirectory(root, true);
		await requireProtectedDirectory(packageRoot, true);
		requireValid(
			isDeepStrictEqual((await readdir(root)).sort(), [
				"build.json",
				manifest.name,
				"manifest.json",
			]),
		);
		requireValid(isDeepStrictEqual(await readdir(packageRoot), ["SKILL.md"]));

		const installedManifest = await readProtectedFile(
			`${root}/manifest.json`,
			reviewedManifest.sizeBytes,
		);
		const manifestSha256 = sha256(installedManifest);
		requireValid(
			manifestSha256 === reviewedManifest.sha256 &&
				isDeepStrictEqual(
					JSON.parse(installedManifest.toString("utf8")),
					manifest,
				),
		);

		const [file] = manifest.files;
		requireValid(
			manifest.files.length === 1 &&
				file &&
				file.path === "SKILL.md" &&
				Number.isInteger(file.sizeBytes) &&
				file.sizeBytes > 0 &&
				file.sizeBytes <= 8192,
		);
		const entry = await readProtectedFile(entryPath, file.sizeBytes);
		const entrySha256 = sha256(entry);
		requireValid(entrySha256 === file.sha256);
		const packageSha256 = sha256(
			`${JSON.stringify({
				domain: "agent-infra.skill-package.v1",
				files: [[file.path, entry.length, entrySha256]],
			})}\n`,
		);
		requireValid(packageSha256 === manifest.packageSha256);

		const expectedBuild = Buffer.from(
			`${JSON.stringify({
				schemaVersion: 1,
				sourceRevision,
				manifestSha256,
				packageSha256,
			})}\n`,
		);
		const build = await readProtectedFile(
			`${root}/build.json`,
			expectedBuild.length,
		);
		requireValid(build.equals(expectedBuild));

		return Object.freeze({
			schemaVersion: 1 as const,
			source: Object.freeze({
				...manifest.source,
				kind: "fixed-deployment" as const,
			}),
			sourceRevision,
			template,
			nativeVersion: releaseVersions[template],
			name: manifest.name,
			version: manifest.version,
			parameter: Object.freeze({
				name: manifest.parameter.name,
				values: Object.freeze([...manifest.parameter.values]),
			}),
			packageRoot,
			entryPath,
			files: Object.freeze([Object.freeze({ ...file })]),
			manifestSha256,
			packageSha256,
		});
	} catch {
		throw new Error("RUNTIME_PASEO_FIXED_SKILL_INVALID");
	}
}

export type PaseoFixedSkillInstallation = Awaited<
	ReturnType<typeof verifyPaseoFixedSkill>
>;
