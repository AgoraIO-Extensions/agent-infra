import { isDeepStrictEqual } from "node:util";
import { browserBuildArgs, readBrowserDeclaration, supportsStandardBrowser } from "./standard-browser.mjs";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { imageDockerfiles, sha256 } from "./image-manifest.mjs";
import { priorPublishedDigest } from "./preview-image-evidence.ts";

const prefix = "ghcr.io/agoraio-extensions/agent-infra";
const templates = ["codex", "claude", "opencode", "pi"];
const mediaTypes = ["application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"];

export async function preparePreviewImage(env: NodeJS.ProcessEnv) {
	const sourceSha = env.PREVIEW_SHA;
	const image = env.PREVIEW_IMAGE ?? "";
	const template = templates.find((id) => image === "agent-runtime-" + id);
	const dockerfile = template ? imageDockerfiles["agent-runtime-host"] : Object.hasOwn(imageDockerfiles, image) ?
		imageDockerfiles[image as keyof typeof imageDockerfiles] : undefined;
	if (!dockerfile || !sourceSha || !/^[a-f0-9]{40}$/u.test(sourceSha)) throw new Error("PREVIEW_IMAGE_INPUT_INVALID");
	if (!env.RUNNER_TEMP || !env.GHCR_TOKEN) throw new Error("PREVIEW_IMAGE_CONTEXT_INVALID");

	const declaration = supportsStandardBrowser(template) ? readBrowserDeclaration(env.STANDARD_BROWSER_DECLARATION) : undefined;
	const browser = declaration ? JSON.parse(declaration) : undefined;
	const browserDeclarationSha256 = declaration ? sha256(declaration) : undefined;
	// Only the protected executor's schema is imported; the candidate image is inspected as data.
	if (declaration) {
		const { BrowserCapabilityDeclarationV1Schema } = await import("../../packages/contracts/src/runtime/browser-capability.ts");
		if (!BrowserCapabilityDeclarationV1Schema.safeParse(browser).success) throw new Error("PREVIEW_BROWSER_DECLARATION_INVALID");
	}

	const work = mkdtempSync(join(env.RUNNER_TEMP, "preview-image-"));
	const authfile = join(work, "auth.json");
	const archive = join(work, "image.tar");
	const repository = `${prefix}/${image}`;
	const tag = `${repository}:preview-${sourceSha}${browserDeclarationSha256 ? "-" + browserDeclarationSha256 : ""}`;
	const childEnv = {
		PATH: env.PATH, HOME: env.HOME, DOCKER_CONFIG: env.DOCKER_CONFIG, DOCKER_HOST: env.DOCKER_HOST,
		DOCKER_CONTEXT: env.DOCKER_CONTEXT, DOCKER_TLS_VERIFY: env.DOCKER_TLS_VERIFY, DOCKER_CERT_PATH: env.DOCKER_CERT_PATH,
		BUILDX_CONFIG: env.BUILDX_CONFIG, BUILDX_BUILDER: env.BUILDX_BUILDER, XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR,
	};
	const skopeo = (args: string[], input?: string) => spawnSync("skopeo", args, {
		env: childEnv, timeout: 10 * 60_000, input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
	});
	try {
		if (skopeo(["login", "--authfile", authfile, "--username", "github-actions", "--password-stdin", "ghcr.io"], env.GHCR_TOKEN).status !== 0)
			throw new Error("PREVIEW_REGISTRY_LOGIN_FAILED");
		const inspect = (ref: string, mode: string) => skopeo(["inspect", "--authfile", authfile, mode, "docker://" + ref]);
		let manifest = inspect(tag, "--raw");
		if (manifest.status !== 0 && (manifest.status !== 1 || manifest.error || !/\bmanifest[ _]unknown\b/iu.test(manifest.stderr?.toString() ?? "")))
			throw new Error("PREVIEW_IMAGE_LOOKUP_FAILED");
		let digest = manifest.status === 0 ? "sha256:" + sha256(manifest.stdout) : undefined;
		let lockHash: string | undefined;
		if (image === "custom-agent-base") {
			const lock = spawnSync("curl", ["--disable", "--fail", "--silent",
				`https://raw.githubusercontent.com/AgoraIO-Extensions/agent-infra/${sourceSha}/pnpm-lock.yaml`],
				{ env: { PATH: env.PATH }, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
			if (lock.status !== 0 || !lock.stdout.length) throw new Error("PREVIEW_LOCKFILE_LOOKUP_FAILED");
			lockHash = sha256(lock.stdout);
		}
		const reuse = digest !== undefined && priorPublishedDigest(env, work, { name: image, sourceSha, repository, browserDeclarationSha256 }, digest) === digest;
		if (!reuse) {
			// BuildKit gets only the public immutable Git context. Registry credentials live in
			// skopeo's private auth file outside that context and are never passed to BuildKit.
			const args = ["buildx", "build", "--platform", "linux/amd64", "--file", dockerfile,
				"--provenance=false", "--sbom=false", "--progress=quiet",
				"--label", `org.opencontainers.image.revision=${sourceSha}`,
				"--build-arg", `SOURCE_COMMIT=${sourceSha}`, "--build-arg", "SOURCE_DATE_EPOCH=0",
				...(lockHash ? ["--label", `agent-infra.lockfile-sha256=${lockHash}`] : []),
				...browserBuildArgs(declaration),
				...(template ? ["--target", template] : []),
				...(image === "web" ? ["--build-arg", "VITE_PLATFORM_LOGOUT_URL=/auth/logout"] : []),
				"--output", `type=oci,dest=${archive},rewrite-timestamp=true`,
				`https://github.com/AgoraIO-Extensions/agent-infra.git#${sourceSha}`];
			const build = spawnSync("docker", args, { env: childEnv, timeout: 30 * 60_000, stdio: "ignore" });
			if (build.status !== 0) throw new Error("PREVIEW_IMAGE_BUILD_FAILED");
			const digestFile = join(work, "published-digest");
			const copy = skopeo(["copy", "--authfile", authfile, "--digestfile", digestFile, "--preserve-digests", "oci-archive:" + archive, "docker://" + tag]);
			if (copy.status !== 0) throw new Error("PREVIEW_IMAGE_PUBLISH_FAILED");
			digest = readFileSync(digestFile, "utf8").trim();
			manifest = inspect(tag, "--raw");
			if (manifest.status !== 0 || digest !== "sha256:" + sha256(manifest.stdout)) throw new Error("PREVIEW_IMAGE_READBACK_FAILED");
		}
		const source = repository + "@" + digest;
		const config = inspect(source, "--config");
		if (config.status !== 0 || !mediaTypes.includes(JSON.parse(manifest.stdout.toString()).mediaType))
			throw new Error("PREVIEW_IMAGE_READBACK_FAILED");
		const metadata = JSON.parse(config.stdout.toString());
		if (metadata.os !== "linux" || metadata.architecture !== "amd64" || metadata.config?.Labels?.["org.opencontainers.image.revision"] !== sourceSha ||
			(lockHash && metadata.config?.Labels?.["agent-infra.lockfile-sha256"] !== lockHash))
			throw new Error("PREVIEW_IMAGE_SOURCE_MISMATCH");
		if (template) {
			const labels = metadata.config?.Labels;
			const raw = labels?.["io.agora.agent.runtime.manifest"];
			let manifest;
			try {
				manifest = declaration
					? (await import("../../packages/contracts/src/workload/registry.ts")).parseRuntimeManifestLabelV1(raw).runtimeManifest
					: JSON.parse(raw);
			} catch {
				throw new Error("PREVIEW_BROWSER_MANIFEST_MISMATCH");
			}
			if (!manifest || labels["io.agora.agent.standard-template"] !== template || !isDeepStrictEqual(manifest.capabilities?.browser, browser))
				throw new Error("PREVIEW_BROWSER_MANIFEST_MISMATCH");
		}
		writeFileSync(join(env.RUNNER_TEMP, "preview-image.json"), JSON.stringify({ sourceSha, name: image, digest, source, browserDeclarationSha256, status: reuse ? "present" : "published" }) + "\n");
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		await preparePreviewImage(process.env);
	} catch (error) {
		console.error(error instanceof Error && /^PREVIEW_[A-Z_]+$/u.test(error.message) ? error.message : "PREVIEW_IMAGE_FAILED");
		process.exitCode = 1;
	}
}
