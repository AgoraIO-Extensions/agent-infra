#!/usr/bin/env node

import {
	access,
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { browserBuildArgs, readBrowserDeclaration, supportsStandardBrowser } from "./standard-browser.mjs";
import { imageDockerfiles, sha256 } from "./image-manifest.mjs";
import { verifyCustomBaseImage } from "./custom-base-image.mjs";
import { describeOciArchiveDifference } from "./oci-archive-diff.mjs";

import { runCommand } from "./run-command.mjs";
import {
	assertCleanRuntimeProbeSource,
	probeRuntimeImage,
} from "./runtime-probe.mjs";

const repositoryRoot = resolve(import.meta.dirname, "../..");
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const timeoutMs = {
	archive: 60_000,
	build: 15 * 60_000,
	git: 30_000,
	inspect: 30_000,
	load: 5 * 60_000,
	probe: 60_000,
	publish: 10 * 60_000,
};
const contextLimit = { bytes: 256 * 1024 * 1024, files: 20_000 };
// Fixed for every commit, as in the local E2E Harness. With rewrite-timestamp, a per-commit
// epoch rewrote file times in every built layer, so unchanged layers (pinned Codex, OpenCode,
// Chromium installs) still got new Digests and ACK re-pulled almost the whole image (#3978).
const sourceDateEpoch = "0";
const repositoryPattern = /^(?:[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[1-9][0-9]{0,4})?\/)?[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/;
const assertInjectedRuntime =
	"const {access,readdir}=await import('node:fs/promises');" +
	"await Promise.all([access('./package.json'),access('./dist/index.mjs')]);" +
	"const reject=async(path)=>{try{await access(path)}catch(error){if(error?.code==='ENOENT')return;throw error}throw new Error('Build metadata found')};" +
	"await Promise.all(['./pnpm-lock.yaml','./pnpm-workspace.yaml','./node_modules/.package-map.json'].map(reject));" +
	"const visit=async(path)=>{for(const entry of await readdir(path,{withFileTypes:true})){const child=path+'/'+entry.name;if(entry.isDirectory())await visit(child);else if(entry.isFile()&&/\\.d\\.(?:[cm]?ts)(?:\\.map)?$/.test(entry.name))throw new Error('TypeScript declarations found')}};" +
	"await visit('.');";
const images = [
	{
		key: "web",
		name: "web",
		dockerfile: "apps/web/Dockerfile",
		buildArgs: [
			"VITE_PLATFORM_LOGIN_URL=/auth/oidc/login",
			"VITE_PLATFORM_LOGOUT_URL=/auth/logout",
		],
		runOptions: [
			"--tmpfs", "/tmp:size=16m,mode=1777",
			"--add-host", "agent-infra-api:127.0.0.1",
		],
		command: ["nginx", "-t"],
	},
	{
		key: "platformApi",
		name: "platform-api",
		dockerfile: "apps/platform-api/Dockerfile",
		command: [
			"node",
			"--input-type=module",
			"-e",
			`${assertInjectedRuntime}await import('@aws-sdk/client-s3');await import('./dist/index.mjs')`,
		],
	},
	{
		key: "platformWorker",
		name: "platform-worker",
		dockerfile: "apps/platform-worker/Dockerfile",
		command: [
			"node",
			"--input-type=module",
			"-e",
			`${assertInjectedRuntime}const {startPlatformWorker}=await import('./dist/index.mjs');const worker=startPlatformWorker({log(){}});worker.stop()`,
		],
	},
	{
		key: "enterpriseDirectorySync",
		name: "enterprise-directory-sync",
		dockerfile: "apps/enterprise-directory-sync/Dockerfile",
		command: [
			"node",
			"--input-type=module",
			"-e",
			`${assertInjectedRuntime}await import('./dist/index.mjs')`,
		],
	},
	{
		key: "agentsAnywhereAdapter",
		name: "agents-anywhere-adapter",
		dockerfile: "apps/agents-anywhere-adapter/Dockerfile",
		runOptions: ["--entrypoint", "node"],
		command: [
			"--input-type=module",
			"-e",
			"const {access}=await import('node:fs/promises');await access('./dist/index.mjs');",
		],
	},
	{
		key: "runtimeHost",
		name: "agent-runtime-host",
		dockerfile: "apps/agent-runtime-host/Dockerfile",
		command: [
			"node",
			"--input-type=module",
			"-e",
			`${assertInjectedRuntime}await import('./dist/index.mjs')`,
		],
	},
];


const standardTemplateImages = ["codex", "claude", "opencode", "pi"].map((key) => ({
	key,
	name: `agent-runtime-${key}`,
	dockerfile: "apps/agent-runtime-host/Dockerfile",
	target: key,
	command: [
		"node", "--input-type=module", "-e",
		`${assertInjectedRuntime}const runtime=await import('@agent-infra/agent-runtime');` +
		(key === "claude" ? "await runtime.verifyClaudeInstallation()" :
			key === "opencode" ? "await runtime.verifyOpenCodeInstallation('/opt/opencode/bin/opencode')" :
			key === "pi" ? "await runtime.verifyPiInstallation()" : "await import('./dist/index.mjs')"),
	],
}));

const customBaseImage = {
	key: "customBase",
	name: "custom-agent-base",
	dockerfile: imageDockerfiles["custom-agent-base"],
	command: ["node", "--version"],
};

const receiverRuntimeImage = {
	key: "ack4438Receiver",
	name: "ack-4438-receiver",
	dockerfile: imageDockerfiles["ack-4438-receiver"],
	runOptions: ["--entrypoint", "node"],
	command: ["-e", "if (process.versions.node.split('.')[0] !== '24') process.exit(1)"],
};

const signedOwnEntryImage = {
	key: "signedOwnEntry",
	name: "custom-agent-web-signed",
	dockerfile: "tests/fixtures/custom-agent-web/Dockerfile.signed",
	runOptions: ["--entrypoint", "node"],
	command: ["--check", "/app/signed-server.ts"],
};

function fail(message) {
	throw new Error(message);
}

async function unavailable(path) {
	try {
		await access(path);
		return false;
	} catch {
		return true;
	}
}

function assertCheckout(git, commitSha) {
	const head = runCommand(git, ["rev-parse", "HEAD"], {
		cwd: repositoryRoot,
		name: "Git HEAD check",
		timeoutMs: timeoutMs.git,
	});
	const status = runCommand(
		git,
		["status", "--porcelain", "--untracked-files=all"],
		{
			cwd: repositoryRoot,
			name: "Git status check",
			timeoutMs: timeoutMs.git,
		},
	);
	if (head !== commitSha || status) {
		fail("Git checkout changed during image build");
	}
	return assertCleanRuntimeProbeSource(status, commitSha);
}

function trackedFiles(git, commitSha) {
	const records = runCommand(
		git,
		["ls-tree", "-r", "-l", "-z", "--full-tree", commitSha],
		{
			cwd: repositoryRoot,
			name: "Git build context listing",
			timeoutMs: timeoutMs.git,
		},
	)
		.split("\0")
		.filter(Boolean);
	if (records.length === 0 || records.length > contextLimit.files) {
		fail("Git build context file count is invalid");
	}
	let bytes = 0;
	const paths = records.map((record) => {
		const separator = record.indexOf("\t");
		const header = record.slice(0, separator);
		const match = /^(100644|100755) blob [a-f0-9]{40,64} +([0-9]+)$/.exec(
			header,
		);
		if (separator < 0 || !match) {
			fail("Git build context contains an unsupported entry");
		}
		bytes += Number(match[2]);
		if (!Number.isSafeInteger(bytes) || bytes > contextLimit.bytes) {
			fail("Git build context exceeds its limit");
		}
		const path = record.slice(separator + 1);
		const segments = path.split("/");
		if (
			path.startsWith("/") ||
			/[\u0000-\u001f\u007f]/.test(path) ||
			segments.some(
				(segment) => segment === "" || segment === "." || segment === "..",
			)
		) {
			fail("Git build context contains an unsafe path");
		}
		return path;
	});
	if (new Set(paths).size !== paths.length) {
		fail("Git build context contains duplicate paths");
	}
	return paths.toSorted();
}

async function extractedFiles(root) {
	const paths = [];
	let bytes = 0;
	async function visit(directory, prefix = "") {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				await visit(path, relativePath);
			} else if (entry.isFile()) {
				paths.push(relativePath);
				bytes += (await stat(path)).size;
				if (paths.length > contextLimit.files || bytes > contextLimit.bytes) {
					fail("Extracted build context exceeds its limit");
				}
			} else {
				fail("Extracted build context contains an unsupported entry");
			}
		}
	}
	await visit(root);
	return paths.toSorted();
}

async function createBuildContext({ git, commitSha, temp }) {
	assertCheckout(git, commitSha);
	const expectedFiles = trackedFiles(git, commitSha);
	assertCheckout(git, commitSha);
	const archivePath = join(temp, "context.tar");
	const contextPath = join(temp, "context");
	await mkdir(contextPath);
	runCommand(
		git,
		["archive", "--format=tar", `--output=${archivePath}`, commitSha],
		{
			cwd: repositoryRoot,
			name: "Git build context archive",
			timeoutMs: timeoutMs.archive,
		},
	);
	assertCheckout(git, commitSha);
	const archive = await stat(archivePath);
	if (!archive.isFile() || archive.size > contextLimit.bytes) {
		fail("Git build context archive exceeds its limit");
	}
	runCommand(
		process.env.TAR_BIN ?? "tar",
		["-xf", archivePath, "-C", contextPath],
		{
			cwd: repositoryRoot,
			name: "Git build context extraction",
			timeoutMs: timeoutMs.archive,
		},
	);
	if (JSON.stringify(await extractedFiles(contextPath)) !== JSON.stringify(expectedFiles)) {
		fail("Extracted build context does not match Git HEAD");
	}
	await rm(archivePath, { force: true });
	assertCheckout(git, commitSha);
	return contextPath;
}

async function buildImage({
	image,
	commitSha,
	epoch,
	platform,
	platformTag,
	prefix,
	imageTag,
	temp,
	contextPath,
	git,
}) {
	const phase = (name) =>
		console.info(JSON.stringify({ phase: name, image: image.key, platform, imageTag }));
	phase("build.start");
	const docker = process.env.DOCKER_BIN ?? "docker";
	const repository = `${prefix}/${image.name}`;
	const reference = `${repository}:${imageTag}-${platformTag}`;
	const labels = image.key === "customBase" ? [
		"--label", `org.opencontainers.image.revision=${commitSha}`,
		"--label", `agent-infra.lockfile-sha256=${sha256(await readFile(join(contextPath, "pnpm-lock.yaml")))}`,
	] : [];
	const browser = supportsStandardBrowser(image.key) ? readBrowserDeclaration(process.env.STANDARD_BROWSER_DECLARATION) : undefined;
	const digests = [];
	const archivePaths = [];
	let archivePath;
	for (const pass of [1, 2]) {
		phase(`build.pass.${pass}.start`);
		assertCheckout(git, commitSha);
		const metadataPath = join(temp, `${image.name}-${pass}.json`);
		archivePath = join(temp, `${image.name}-${pass}.oci.tar`);
		archivePaths.push(archivePath);
		runCommand(
			docker,
			[
				"buildx",
				"build",
				"--file",
				join(contextPath, image.dockerfile),
				"--platform",
				platform,
				"--build-arg",
				`SOURCE_DATE_EPOCH=${epoch}`,
				...browserBuildArgs(browser),
				...(image.buildArgs ?? []).flatMap((value) => ["--build-arg", value]),
				...([
					"apps/agent-runtime-host/Dockerfile",
					"apps/platform-api/Dockerfile",
					"tests/fixtures/custom-agent-web/Dockerfile.signed",
				].includes(image.dockerfile)
					? ["--build-arg", `SOURCE_COMMIT=${commitSha}`]
					: []),
				...(image.target ? ["--target", image.target] : []),
				...labels,
				"--provenance=false",
				"--sbom=false",
				"--no-cache",
				"--tag",
				reference,
				"--output",
				`type=oci,dest=${archivePath},rewrite-timestamp=true`,
				"--metadata-file",
				metadataPath,
				"--progress=quiet",
				contextPath,
			],
			{
				cwd: repositoryRoot,
				env: { ...process.env, BUILDX_GIT_INFO: "false" },
				name: `${image.key} image build ${pass}`,
				timeoutMs: timeoutMs.build,
				onFailure: (stderr) => console.error(JSON.stringify({
					phase: "build.failure",
					step: "image.build",
					category: buildFailureCategory(stderr),
					image: image.key,
					platform,
					source: commitSha,
					commitSha,
					job: ["infrastructure", "platform"].includes(process.env.GITHUB_JOB) ? process.env.GITHUB_JOB : undefined,
					runId: /^[1-9][0-9]{0,19}$/.test(process.env.GITHUB_RUN_ID ?? "") ? process.env.GITHUB_RUN_ID : undefined,
					runAttempt: /^[1-9][0-9]{0,5}$/.test(process.env.GITHUB_RUN_ATTEMPT ?? "") ? process.env.GITHUB_RUN_ATTEMPT : undefined,
				})),
			},
		);
		assertCheckout(git, commitSha);
		phase(`build.pass.${pass}.complete`);
		let metadata;
		try {
			metadata = JSON.parse(await readFile(metadataPath, "utf8"));
		} catch {
			fail(`${image.key} image metadata is invalid`);
		}
		const digest = metadata["containerimage.digest"];
		if (!digestPattern.test(digest)) {
			fail(`${image.key} image digest is invalid`);
		}
		digests.push(digest);
	}
	if (digests[0] !== digests[1]) {
		// Diagnostics only explain the mismatch; the build still fails here.
		for (const line of await describeOciArchiveDifference(...archivePaths)) {
			console.error(`${image.key} reproducibility: ${line}`);
		}
		fail(`${image.key} image is not reproducible`);
	}
	runCommand(
		docker,
		["load", "--input", archivePath],
		{
			cwd: repositoryRoot,
			name: `${image.key} image load`,
			timeoutMs: timeoutMs.load,
		},
	);
	phase("load.complete");
	if (browser) {
		const manifest = runCommand(docker, [
			"image", "inspect", "--format", '{{index .Config.Labels "io.agora.agent.runtime.manifest"}}', reference,
		], { cwd: repositoryRoot, name: `${image.key} Browser manifest inspection`, timeoutMs: timeoutMs.inspect });
		if (JSON.stringify(JSON.parse(manifest).capabilities?.browser) !== browser)
			fail(`${image.key} Browser declaration differs from build input`);
		runCommand(docker, [
			"run", "--rm", "--read-only", "--entrypoint", "node", reference,
			"--input-type=module", "-e",
			"import {RuntimeManifestBrowserAdmissionV1Schema} from '@agent-infra/contracts/workload';" +
			"RuntimeManifestBrowserAdmissionV1Schema.parse(JSON.parse(process.argv[1]));", manifest,
		], { cwd: repositoryRoot, name: `${image.key} Browser manifest validation`, timeoutMs: timeoutMs.probe });
	}
	const user = runCommand(
		docker,
		["image", "inspect", "--format", "{{.Config.User}}", reference],
		{
			cwd: repositoryRoot,
			name: `${image.key} image user inspection`,
			timeoutMs: timeoutMs.inspect,
		},
	);
	const runtimeUser = user.split(":", 1)[0];
	if (!runtimeUser || runtimeUser === "root" || /^0+$/.test(runtimeUser)) {
		fail(`${image.key} image runtime user must be non-root`);
	}
	const effectiveUid = runCommand(
		docker,
		[
			"run",
			"--rm",
			"--read-only",
			...(image.runOptions ?? []),
			"--entrypoint",
			"id",
			reference,
			"-u",
		],
		{
			cwd: repositoryRoot,
			name: `${image.key} image effective user probe`,
			timeoutMs: timeoutMs.probe,
		},
	);
	if (!/^[0-9]+$/.test(effectiveUid) || /^0+$/.test(effectiveUid)) {
		fail(`${image.key} image effective UID must be non-root`);
	}
	runCommand(
		docker,
		[
			"run",
			"--rm",
			"--read-only",
			...(image.runOptions ?? []),
			reference,
			...image.command,
		],
		{
			cwd: repositoryRoot,
			name: `${image.key} read-only runtime probe`,
			timeoutMs: timeoutMs.probe,
		},
	);
	phase("probe.complete");
	const source = assertCheckout(git, commitSha);
	const runtimeProbe =
		(image.key === "runtimeHost" || image.key === "codex")
			? await probeRuntimeImage({
					image: reference,
					source,
					imageDigest: digests[1],
					contextPath,
				})
			: undefined;
	return {
		archivePath,
		digest: digests[1],
		repository,
		reference,
		runtimeProbe,
	};
}

function publishFailureCategory(stderr) {
	const text = String(stderr ?? "").toLowerCase();
	if (/\b(?:unauthori[sz]ed|denied|forbidden|permission_denied|insufficient_scope)\b/.test(text)) return "authorization";
	if (/\b(?:timeout|timed out|connection (?:refused|reset|closed)|network is unreachable|no such host|unexpected eof|tls handshake|context deadline exceeded|service unavailable)\b/.test(text)) return "network";
	return "unknown";
}

function buildFailureCategory(stderr) {
	const text = String(stderr ?? "").toLowerCase();
	if (/\b(?:etimedout|timeout|timed out|context deadline exceeded)\b/.test(text)) return "timeout";
	if (/\b(?:http\/\d(?:\.\d)?\s+|status code\s*[:=]?\s*|unexpected status[^\n]*\b)[45]\d{2}\b/.test(text)) return "http";
	if (/\b(?:buildkit|buildx|docker (?:daemon|engine)|only one connection|unable to lease|runner|no space left on device|eacces|enoent|sig(?:kill|term))\b/.test(text)) return "runner";
	return "transport";
}

function publishImage({ image, builtImage, registryInsecure, git, commitSha, platform }) {
	console.info(JSON.stringify({ phase: "publish.start", image: image.key, reference: builtImage.reference }));
	const docker = process.env.DOCKER_BIN ?? "docker";
	assertCheckout(git, commitSha);
	runCommand(docker, ["load", "--input", builtImage.archivePath], {
		cwd: repositoryRoot,
		name: `${image.key} publication image load`,
		timeoutMs: timeoutMs.load,
	});
	assertCheckout(git, commitSha);
	runCommand(docker, ["push", builtImage.reference], {
		cwd: repositoryRoot,
		name: `${image.key} image publication`,
		timeoutMs: timeoutMs.publish,
		onFailure: (stderr) => console.error(JSON.stringify({
			phase: "publish.failure",
			step: "image.push",
			category: publishFailureCategory(stderr),
			image: image.key,
			platform,
			source: commitSha,
			commitSha,
			job: ["infrastructure", "platform"].includes(process.env.GITHUB_JOB) ? process.env.GITHUB_JOB : undefined,
			runId: /^[1-9][0-9]{0,19}$/.test(process.env.GITHUB_RUN_ID ?? "") ? process.env.GITHUB_RUN_ID : undefined,
			runAttempt: /^[1-9][0-9]{0,5}$/.test(process.env.GITHUB_RUN_ATTEMPT ?? "") ? process.env.GITHUB_RUN_ATTEMPT : undefined,
		})),
	});
	console.info(JSON.stringify({ phase: "publish.push.complete", image: image.key, reference: builtImage.reference }));
	assertCheckout(git, commitSha);
	const output = runCommand(
		docker,
		[
			"manifest",
			"inspect",
			...(registryInsecure ? ["--insecure"] : []),
			"--verbose",
			builtImage.reference,
		],
		{
			cwd: repositoryRoot,
			name: `${image.key} published image inspection`,
			timeoutMs: timeoutMs.inspect,
		},
	);
	let digest;
	try {
		digest = JSON.parse(output)?.Descriptor?.digest;
	} catch {
		fail(`${image.key} published image metadata is invalid`);
	}
	if (!digestPattern.test(digest)) {
		fail(`${image.key} published image digest is invalid`);
	}
	if (digest !== builtImage.digest) {
		fail(`${image.key} published image digest does not match verified build`);
	}
	return { repository: builtImage.repository, digest };
}

async function main() {
	const [manifestArgument, ...extra] = process.argv.slice(2);
	const customBase = extra.includes("--custom-base-image");
	const imageOption = extra.find((value) => value.startsWith("--images="));
	if (
		!manifestArgument ||
		extra.some((value) => value !== "--custom-base-image" && value !== imageOption)
	) {
		fail(
			"usage: build-images.mjs <image-manifest.json> [--images=web,platformApi,platformWorker,enterpriseDirectorySync,agentsAnywhereAdapter,runtimeHost,codex,claude,opencode,pi,ack4438Receiver,signedOwnEntry] [--custom-base-image]",
		);
	}
	if (customBase && imageOption) fail("custom base image cannot be combined with --images");
	const selectedImages = customBase
		? [customBaseImage]
		: (() => {
			const names = imageOption
				? imageOption.slice("--images=".length).split(",").filter(Boolean)
				: images.map((image) => image.key);
			if (names.length === 0 || new Set(names).size !== names.length) {
				fail("image selection must contain at least one unique image key");
			}
			const selected = [...images, ...standardTemplateImages, receiverRuntimeImage, signedOwnEntryImage].filter((image) => names.includes(image.key));
			if (selected.length !== names.length) {
				fail(`unknown image selection: ${names.join(",")}`);
			}
			return selected;
		})();
	const manifestPath = resolve(manifestArgument);
	const runtimeProbePath = `${manifestPath}.runtime-probe.json`;
	const runtimeProbeImage = selectedImages.find((image) => image.key === "runtimeHost" || image.key === "codex");
	if (runtimeProbeImage && !(await unavailable(runtimeProbePath))) {
		fail("runtime probe evidence already exists");
	}
	if (!(await unavailable(manifestPath))) {
		fail("image manifest already exists");
	}
	if (await unavailable(dirname(manifestPath))) {
		fail("image manifest directory does not exist");
	}

	const git = process.env.GIT_BIN ?? "git";
	if (
		runCommand(git, ["status", "--porcelain", "--untracked-files=all"], {
			cwd: repositoryRoot,
			name: "Git status",
			timeoutMs: timeoutMs.git,
		})
	) {
		fail("image builds require a clean Git worktree");
	}
	const commitSha = runCommand(git, ["rev-parse", "HEAD"], {
		cwd: repositoryRoot,
		name: "Git HEAD",
		timeoutMs: timeoutMs.git,
	});
	if (!/^[a-f0-9]{40}$/.test(commitSha)) fail("Git HEAD is invalid");

	const platform = process.env.PLATFORM ?? "linux/amd64";
	if (!/^linux\/(?:amd64|arm64)$/.test(platform)) fail("PLATFORM is invalid");
	const platformTag = platform.replace("/", "-");
	const imageTag = process.env.IMAGE_TAG ?? commitSha;
	if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,114}$/.test(imageTag)) fail("IMAGE_TAG is invalid");
	const prefix = process.env.IMAGE_REPOSITORY_PREFIX;
	if (!prefix) fail("image repository prefix is required");
	if (!repositoryPattern.test(prefix)) {
		fail("IMAGE_REPOSITORY_PREFIX is invalid");
	}
	const registryInsecureValue = process.env.IMAGE_REGISTRY_INSECURE;
	if (
		registryInsecureValue !== undefined &&
		!["true", "false"].includes(registryInsecureValue)
	) {
		fail("IMAGE_REGISTRY_INSECURE is invalid");
	}
	const registryInsecure = registryInsecureValue === "true";

	const temp = await mkdtemp(join(tmpdir(), "agent-infra-image-build-"));
	try {
		const contextPath = await createBuildContext({ git, commitSha, temp });
		const buildResults = {};
		for (const image of selectedImages) {
			buildResults[image.key] = await buildImage({
				image,
				commitSha,
				epoch: sourceDateEpoch,
				platform,
				platformTag,
				prefix,
				imageTag,
				temp,
				contextPath,
				git,
			});
		}
		let baseEvidence;
		if (customBase) {
			const dockerfile = await readFile(join(contextPath, customBaseImage.dockerfile));
			const parentImage = /^FROM\s+(\S+)/m.exec(dockerfile.toString())?.[1];
			if (!/@sha256:[a-f0-9]{64}$/.test(parentImage ?? "")) fail("Base Image parent must use a Digest");
			baseEvidence = {
				parentImage,
				dockerfileSha256: sha256(dockerfile),
				localInheritance: await verifyCustomBaseImage(buildResults.customBase.reference, { contextPath }),
			};
		}
		const builtImages = {};
		for (const image of selectedImages) {
			builtImages[image.key] = publishImage({
				image,
				builtImage: buildResults[image.key],
				registryInsecure,
				git,
				commitSha,
				platform,
			});
		}
		assertCheckout(git, commitSha);
		if (customBase) {
			const image = builtImages.customBase;
			baseEvidence.inheritance = await verifyCustomBaseImage(`${image.repository}@${image.digest}`, {
				published: true, contextPath,
			});
			assertCheckout(git, commitSha);
		} else if (runtimeProbeImage) {
			await writeFile(
				runtimeProbePath,
				`${JSON.stringify(buildResults[runtimeProbeImage.key].runtimeProbe, null, 2)}\n`,
				{ flag: "wx" },
			);
		}
		await writeFile(
			manifestPath,
			`${JSON.stringify(
				{ schemaVersion: 1, commitSha, platform, images: builtImages, ...(customBase ? { customBase: baseEvidence } : {}) },
				null,
				2,
			)}\n`,
			{ flag: "wx" },
		);
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
	console.info(`immutable image manifest written to ${manifestPath}`);
}

main().catch((error) => {
	console.error(error instanceof Error ? error.message : "image build failed");
	process.exitCode = 1;
});
