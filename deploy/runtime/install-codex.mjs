import { execFileSync } from "node:child_process";
import {
	chmod,
	chown,
	copyFile,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	buildCodexModelCatalog,
	sha256,
	upstreamCatalogUrl,
} from "./codex-models.mjs";

const releasePath = new URL(
	"../../packages/agent-runtime/src/codex-release.json",
	import.meta.url,
);
const release = JSON.parse(await readFile(releasePath, "utf8"));
// #2978：模型目录的两个固定摘要（ADR-0029 起只含固定上游的内置条目）。
const modelCatalog = JSON.parse(
	await readFile(
		new URL(
			"../../packages/agent-runtime/src/codex-models.json",
			import.meta.url,
		),
		"utf8",
	),
);

// The upstream archive can carry a non-root owner on its executable entry.
// `fs.copyFile` preserves that metadata on Linux, so normalize the installed
// payload owner when the image build is running as root. The runtime verifier
// requires the immutable installation hierarchy to remain root-owned; a
// non-root local fixture/test install remains usable and is rejected by that
// verifier if it is ever used as a production image.
async function normalizeRootOwnership(path) {
	if (typeof process.getuid === "function" && process.getuid() === 0)
		await chown(path, 0, 0);
}

// Call only for this invocation's staging or already-replaced backup. Never
// follow links from the previous installation into unrelated directories.
async function removeIsolatedTree(path) {
	if ((await lstat(path)).isDirectory()) {
		await chmod(path, 0o700);
		for (const name of await readdir(path))
			await removeIsolatedTree(join(path, name));
	}
	await rm(path, { recursive: true, force: true });
}

const downloadBudgetMs = 300_000;
const downloadAttempts = 3;
const retryableTransportCodes = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);
const certificateCode = /(?:^|_)CERT(?:IFICATE)?(?:_|$)|^UNABLE_TO_VERIFY_LEAF_SIGNATURE$/u;

class LegalDownloadError extends Error {}

function transportKind(error) {
	const seen = new Set();
	let retryable = false;
	for (let current = error; current && !seen.has(current); current = current.cause) {
		seen.add(current);
		const { code } = current;
		// A certificate failure must not be retried through a socket wrapper.
		if (typeof code === "string" && certificateCode.test(code)) return "trust";
		if (retryableTransportCodes.has(code)) retryable = true;
	}
	return retryable ? "retryable" : "other";
}

async function downloadBytes(url, expected, { pinnedAssetId, legalFile } = {}) {
	const signal = AbortSignal.timeout(downloadBudgetMs);
	const unavailable = new Error("Codex release asset unavailable");
	const mismatch = new Error("Codex release asset checksum mismatch");
	const failed = new Error("Codex release asset download failed");
	const validAssetId = (value) => Number.isSafeInteger(value) && value > 0;
	const officialAssetFallback = async (fallbackAssetId) => {
		const parsed = new URL(url);
		const match = /^\/openai\/codex\/releases\/download\/([^/]+)\/([^/]+\.tar\.gz)$/u.exec(parsed.pathname);
		if (!match) throw unavailable;
		const [, tag, assetName] = match;
		let assetId = validAssetId(fallbackAssetId) ? fallbackAssetId : undefined;
		try {
			const metadata = await fetch(
				`https://api.github.com/repos/openai/codex/releases/tags/${encodeURIComponent(tag)}`,
				{ signal, headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "agent-infra-codex-installer" } },
			);
			if (metadata.ok) {
				const releaseMetadata = await metadata.json();
				if (releaseMetadata?.tag_name !== tag) throw unavailable;
				const assets = Array.isArray(releaseMetadata.assets)
					? releaseMetadata.assets.filter((asset) => asset?.name === assetName)
					: [];
				if (assets.length !== 1 || !validAssetId(assets[0]?.id)) throw unavailable;
				assetId = assets[0].id;
			}
		} catch (error) {
			if (error === unavailable) throw error;
		}
		if (!validAssetId(assetId)) throw unavailable;
		const response = await fetch(
			`https://api.github.com/repos/openai/codex/releases/assets/${assetId}?download=1&cache=${Date.now()}`,
			{
				signal,
				headers: {
					Accept: "application/octet-stream",
					"X-GitHub-Api-Version": "2022-11-28",
					"User-Agent": "agent-infra-codex-installer",
					"Cache-Control": "no-cache",
				},
			},
		);
		if (!response.ok) throw unavailable;
		const bytes = Buffer.from(await response.arrayBuffer());
		if (sha256(bytes) !== expected) throw mismatch;
		return bytes;
	};
	for (let attempt = 1; attempt <= downloadAttempts; attempt++) {
		let response;
		try {
			response = await fetch(url, { signal });
			if (!response.ok) {
				await response.body?.cancel().catch(() => undefined);
				if (!legalFile && response.status >= 500)
					return await officialAssetFallback(pinnedAssetId);
				throw unavailable;
			}
			const bytes = Buffer.from(await response.arrayBuffer());
			if (sha256(bytes) !== expected) throw mismatch;
			return bytes;
		} catch (error) {
			// Only our own errors supply the prefix. Never copy a fetch exception
			// or a previous attempt's status into the build output.
			const status = response?.status;
			const hasStatus = Number.isInteger(status) && status >= 100 && status <= 599;
			const failure = (original, kind) => {
				if (legalFile !== "LICENSE" && legalFile !== "NOTICE") return original;
				const http = hasStatus ? ` status=${status}` : "";
				return new LegalDownloadError(
					`${original.message} file=${legalFile} kind=${kind} attempt=${attempt}${http}`,
				);
			};
			if (error === unavailable) throw failure(unavailable, hasStatus ? "http" : "no-response");
			if (error === mismatch) throw failure(mismatch, "checksum");
			const kind = transportKind(error);
			if (kind === "trust") throw failure(failed, "trust");
			if (kind === "retryable" && !signal.aborted && attempt < downloadAttempts) {
				try {
					await delay(250 * attempt, undefined, { signal });
					continue;
				} catch {
					// The same download budget expired during backoff.
				}
			}
			throw failure(failed, response ? "body" : "no-response");
		}
	}
	throw failed;
}

async function download(url, expected, path, source) {
	await writeFile(path, await downloadBytes(url, expected, source));
}

const [architecture, destination, ...extra] = process.argv.slice(2);
const artifact = release.artifacts[architecture];
const codeModeHostArtifact = release.codeModeHostArtifacts?.[architecture];
if (!artifact || !destination || extra.length) {
	throw new Error("usage: install-codex.mjs <amd64|arm64> <destination>");
}
if (release.schemaVersion !== undefined || release.distribution !== undefined) {
	throw new Error("Unsupported Codex release manifest");
}
for (const executable of [artifact, codeModeHostArtifact])
	if (
		typeof executable?.name !== "string" ||
		(executable?.assetId !== undefined &&
			(!Number.isSafeInteger(executable.assetId) || executable.assetId <= 0)) ||
		!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(executable.name)
	)
		throw new Error("Invalid Codex executable archive member");
const installRoot = resolve(destination);
const installParent = dirname(installRoot);
await mkdir(installParent, { recursive: true });
const stagingRoot = await mkdtemp(join(installParent, ".codex-install-"));
let committed = false;
try {
	const directory = await mkdtemp(join(tmpdir(), "codex-install-"));
	try {
		const bin = resolve(stagingRoot, "bin");
		const share = resolve(stagingRoot, "share");
		await mkdir(bin, { recursive: true });
		await mkdir(share, { recursive: true });
		await normalizeRootOwnership(stagingRoot);
		await normalizeRootOwnership(bin);
		await normalizeRootOwnership(share);
		for (const [executable, installedName] of [
			[artifact, "codex"],
			[codeModeHostArtifact, "codex-code-mode-host"],
		]) {
			const archive = join(directory, `${installedName}.tar.gz`);
			await download(
				`https://github.com/openai/codex/releases/download/${release.provenance.upstreamTag}/${executable.name}.tar.gz`,
				executable.archiveSha256,
				archive,
				{ pinnedAssetId: executable.assetId },
			);
			execFileSync("tar", ["-xzf", archive, "-C", directory, executable.name], {
				stdio: "ignore",
			});
			const binaryPath = join(directory, executable.name);
			const binaryInfo = await lstat(binaryPath);
			if (!binaryInfo.isFile() || binaryInfo.isSymbolicLink())
				throw new Error("Codex executable archive member is not a regular file");
			if (sha256(await readFile(binaryPath)) !== executable.executableSha256)
				throw new Error("Codex executable checksum mismatch");
			await copyFile(binaryPath, join(bin, installedName));
			await normalizeRootOwnership(join(bin, installedName));
			await chmod(join(bin, installedName), 0o555);
		}
		await copyFile(releasePath, join(share, "release.json"));
		await normalizeRootOwnership(join(share, "release.json"));
		await chmod(join(share, "release.json"), 0o444);
		for (const [name, sha256] of Object.entries(release.legal)) {
			if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name))
				throw new Error("Invalid Codex legal file name");
			const legalPath = join(share, name);
			await download(
				`https://raw.githubusercontent.com/openai/codex/${release.provenance.upstreamCommit}/${name}`,
				sha256,
				legalPath,
				{ legalFile: name },
			);
			await normalizeRootOwnership(legalPath);
			await chmod(legalPath, 0o444);
		}
		// #2978：固定提交的内置目录（ADR-0029 起不含追加条目）；两个摘要都核对后才写入。
		const catalog = buildCodexModelCatalog(
			await downloadBytes(
				upstreamCatalogUrl(release.provenance.upstreamCommit),
				modelCatalog.upstreamSha256,
			),
		);
		if (sha256(catalog) !== modelCatalog.sha256)
			throw new Error("Codex model catalog checksum mismatch");
		const catalogPath = join(share, "models.json");
		await writeFile(catalogPath, catalog);
		await normalizeRootOwnership(catalogPath);
		await chmod(catalogPath, 0o444);
		await chmod(share, 0o555);
		await chmod(bin, 0o555);
		await chmod(stagingRoot, 0o555);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
	let previousRoot;
	try {
		await lstat(installRoot);
		previousRoot = await mkdtemp(
			join(installParent, ".codex-install-previous-"),
		);
		await rm(previousRoot, { recursive: true, force: true });
		await rename(installRoot, previousRoot);
	} catch (error) {
		if (error?.code !== "ENOENT") throw error;
	}
	try {
		await rename(stagingRoot, installRoot);
		committed = true;
	} catch (error) {
		if (previousRoot) {
			try {
				await rename(previousRoot, installRoot);
			} catch (restoreError) {
				throw new AggregateError(
					[error, restoreError],
					"Failed to restore the previous Codex installation",
				);
			}
		}
		throw error;
	}
	if (previousRoot) {
		try {
			await removeIsolatedTree(previousRoot);
		} catch {
			console.warn(
				"Codex installation committed; previous installation cleanup failed",
			);
		}
	}
} catch (error) {
	if (!(error instanceof LegalDownloadError)) throw error;
	// Throwing from the CLI would also print Node's stack and local paths.
	console.error(error.message);
	process.exitCode = 1;
} finally {
	if (!committed) await removeIsolatedTree(stagingRoot);
}
