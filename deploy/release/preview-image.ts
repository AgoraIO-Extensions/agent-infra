import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { imageDockerfiles } from "./image-manifest.mjs";

const prefix = "ghcr.io/agoraio-extensions/agent-infra";
const templates = ["codex", "claude", "opencode", "pi"];
const mediaTypes = ["application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"];

export function preparePreviewImage(env: NodeJS.ProcessEnv) {
	const sourceSha = env.PREVIEW_SHA;
	const image = env.PREVIEW_IMAGE ?? "";
	const template = templates.find((id) => image === "agent-runtime-" + id);
	const dockerfile = template ? imageDockerfiles["agent-runtime-host"] : Object.hasOwn(imageDockerfiles, image) ?
		imageDockerfiles[image as keyof typeof imageDockerfiles] : undefined;
	if (!dockerfile || !sourceSha || !/^[a-f0-9]{40}$/u.test(sourceSha)) throw new Error("PREVIEW_IMAGE_INPUT_INVALID");
	if (!env.RUNNER_TEMP || !env.GHCR_TOKEN) throw new Error("PREVIEW_IMAGE_CONTEXT_INVALID");

	const work = mkdtempSync(join(env.RUNNER_TEMP, "preview-image-"));
	const authfile = join(work, "auth.json");
	const archive = join(work, "image.tar");
	const repository = `${prefix}/${image}`;
	const tag = `${repository}:preview-${sourceSha}`;
	const { GHCR_TOKEN: token, ...childEnv } = env;
	const skopeo = (args: string[], input?: string) => spawnSync("skopeo", args, {
		env: childEnv, encoding: "utf8", timeout: 10 * 60_000, input, stdio: ["pipe", "pipe", "pipe"],
	});
	try {
		if (skopeo(["login", "--authfile", authfile, "--username", "github-actions", "--password-stdin", "ghcr.io"], token).status !== 0)
			throw new Error("PREVIEW_REGISTRY_LOGIN_FAILED");
		const inspect = (ref: string, mode: string) => skopeo(["inspect", "--authfile", authfile, mode, "docker://" + ref]);
		let manifest = inspect(tag, "--raw");
		let publishedDigest: string | undefined;
		if (manifest.status !== 0) {
			if (!/manifest unknown|manifest_unknown/i.test(manifest.stderr ?? "")) throw new Error("PREVIEW_IMAGE_LOOKUP_FAILED");
			// BuildKit gets only the public immutable Git context. Registry credentials live in
			// skopeo's private auth file outside that context and are never passed to BuildKit.
			const args = ["buildx", "build", "--platform", "linux/amd64", "--file", dockerfile,
				"--provenance=false", "--sbom=false", "--progress=quiet",
				"--label", `org.opencontainers.image.revision=${sourceSha}`,
				"--build-arg", `SOURCE_COMMIT=${sourceSha}`, "--build-arg", "SOURCE_DATE_EPOCH=0",
				...(template ? ["--target", template] : []),
				...(image === "web" ? ["--build-arg", "VITE_PLATFORM_LOGOUT_URL=/auth/logout"] : []),
				"--output", `type=oci,dest=${archive},rewrite-timestamp=true`,
				`https://github.com/AgoraIO-Extensions/agent-infra.git#${sourceSha}`];
			const build = spawnSync("docker", args, { env: childEnv, timeout: 30 * 60_000, stdio: "ignore" });
			if (build.status !== 0) throw new Error("PREVIEW_IMAGE_BUILD_FAILED");
			const digestFile = join(work, "published-digest");
			const copy = skopeo(["copy", "--authfile", authfile, "--digestfile", digestFile, "--preserve-digests", "oci-archive:" + archive, "docker://" + tag]);
			if (copy.status !== 0) throw new Error("PREVIEW_IMAGE_PUBLISH_FAILED");
			manifest = inspect(tag, "--raw");
			publishedDigest = readFileSync(digestFile, "utf8").trim();
		}
		if (manifest.status !== 0) throw new Error("PREVIEW_IMAGE_READBACK_FAILED");
		const digest = "sha256:" + createHash("sha256").update(manifest.stdout).digest("hex");
		if (publishedDigest !== undefined && publishedDigest !== digest) throw new Error("PREVIEW_IMAGE_READBACK_FAILED");
		const source = repository + "@" + digest;
		const config = inspect(source, "--config");
		if (config.status !== 0 || !mediaTypes.includes(JSON.parse(manifest.stdout).mediaType))
			throw new Error("PREVIEW_IMAGE_READBACK_FAILED");
		const metadata = JSON.parse(config.stdout);
		if (metadata.os !== "linux" || metadata.architecture !== "amd64" || metadata.config?.Labels?.["org.opencontainers.image.revision"] !== sourceSha)
			throw new Error("PREVIEW_IMAGE_SOURCE_MISMATCH");
		writeFileSync(join(env.RUNNER_TEMP, "preview-image.json"), JSON.stringify({ sourceSha, name: image, digest, source, status: publishedDigest ? "published" : "present" }) + "\n");
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		preparePreviewImage(process.env);
	} catch (error) {
		console.error(error instanceof Error && /^PREVIEW_[A-Z_]+$/u.test(error.message) ? error.message : "PREVIEW_IMAGE_FAILED");
		process.exitCode = 1;
	}
}
