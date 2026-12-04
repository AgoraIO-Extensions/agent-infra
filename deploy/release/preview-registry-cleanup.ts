import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { previewSlot } from "../ack/preview-slot.ts";
import { prefixPattern, previewImageNames } from "./image-mirror.ts";

type Image = { name: string; digest: string };
type InstalledImage = Image & { prefixSha256: string };
type Artifact = { digest: string; tags?: { name: string }[] | null };
const digestPattern = /^sha256:[a-f0-9]{64}$/u;

function hasOnlyMirrorTag(artifact: Artifact) {
	return artifact.tags?.length === 1 && artifact.tags[0]?.name === artifact.digest.replace(":", "-");
}

function installedImages(encoded: string | undefined): InstalledImage[] {
	const invalid = "PREVIEW_REGISTRY_INPUT_INVALID";
	assert(encoded, invalid);
	const bytes = Buffer.from(encoded, "base64");
	assert(bytes.toString("base64") === encoded, invalid);
	let images: unknown;
	try {
		images = JSON.parse(bytes.toString("utf8"));
	} catch {
		throw new Error(invalid);
	}
	assert(Array.isArray(images), invalid);
	const names = new Set<string>();
	const installed = new Map<string, InstalledImage>();
	for (const image of images) {
		assert(image && previewImageNames.includes(image.name), invalid);
		assert(typeof image.digest === "string" && digestPattern.test(image.digest), invalid);
		assert(typeof image.prefixSha256 === "string" && /^[a-f0-9]{64}$/u.test(image.prefixSha256), invalid);
		names.add(image.name);
		installed.set(`${image.prefixSha256}/${image.name}@${image.digest}`, image);
	}
	assert(!images.length || names.size === previewImageNames.length, invalid);
	return [...installed.values()];
}

/** The protected writer runs this after the slot is empty. Shared images live outside the selected slot repository. */
export async function cleanPreviewImages(env: NodeJS.ProcessEnv, fetchImpl = fetch) {
	const slot = previewSlot(env.PREVIEW_SLOT);
	const images = installedImages(env.PREVIEW_CLEANUP_IMAGES);
	const deleted: Image[] = [];
	let preserved = 0;
	if (!images.length) return { deleted, preserved };

	const prefix = env.MIRROR_REPOSITORY_PREFIX ?? "";
	assert(prefixPattern.test(prefix), "PREVIEW_REGISTRY_PREFIX_INVALID");
	const slotPrefixSha256 = createHash("sha256").update(prefix + "/preview/" + slot).digest("hex");
	const candidates = images.filter(image => image.prefixSha256 === slotPrefixSha256);
	preserved = images.length - candidates.length;
	if (!candidates.length) return { deleted, preserved };

	const { MIRROR_REGISTRY_USERNAME: username, MIRROR_REGISTRY_PASSWORD: password } = env;
	assert(username && password, "PREVIEW_REGISTRY_AUTH_MISSING");
	const [host, project, ...repositoryPath] = prefix.split("/");
	const authorization = "Basic " + Buffer.from(username + ":" + password).toString("base64");

	async function request(url: string, method = "GET") {
		const response = await fetchImpl(url, { method, headers: { authorization }, redirect: "error", signal: AbortSignal.timeout(30_000) });
		if (response.status === 404) return undefined;
		assert(response.status === 200, "PREVIEW_REGISTRY_REQUEST_FAILED");
		return response;
	}

	for (const { name, digest } of candidates) {
		const repository = [...repositoryPath, "preview", slot, name].join("/");
		const target = `https://${host}/api/v2.0/projects/${project}/repositories/${encodeURIComponent(encodeURIComponent(repository))}/artifacts/${digest}`;
		const current = await request(target + "?with_tag=true");
		if (!current) continue;
		const artifact: Artifact = await current.json();
		assert(artifact?.digest === digest, "PREVIEW_REGISTRY_DIGEST_MISMATCH");
		if (!hasOnlyMirrorTag(artifact)) {
			preserved++;
			continue;
		}
		const removed = await request(target, "DELETE");
		assert(!await request(target + "?with_tag=true"), "PREVIEW_REGISTRY_DELETE_UNCONFIRMED");
		if (removed) deleted.push({ name, digest });
	}
	return { deleted, preserved };
}

if (import.meta.main) {
	try {
		assert(process.argv.length === 2, "PREVIEW_REGISTRY_INPUT_INVALID");
		const receipt = JSON.stringify(await cleanPreviewImages(process.env));
		console.log(receipt);
		if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, receipt + "\n");
	} catch (error) {
		const message = error instanceof Error ? error.message : "";
		console.error(/^PREVIEW_REGISTRY_[A-Z_]+$/u.test(message) ? message : "PREVIEW_REGISTRY_CLEANUP_FAILED");
		process.exitCode = 1;
	}
}
