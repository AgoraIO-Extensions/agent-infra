import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { prefixPattern, previewImageNames } from "./image-mirror.ts";

type Artifact = { digest: string; tags?: { name: string }[] | null };
const digestPattern = /^sha256:[a-f0-9]{64}$/u;

function hasOnlyMirrorTag(artifact: Artifact) {
	return artifact.tags?.length === 1 && artifact.tags[0]?.name === artifact.digest.replace(":", "-");
}

/** The protected writer runs this after the slot is empty. Shared images live outside preview/p1. */
export async function cleanPreviewImages(env: NodeJS.ProcessEnv, fetchImpl = fetch) {
	const prefix = env.MIRROR_REPOSITORY_PREFIX ?? "";
	assert(prefixPattern.test(prefix), "PREVIEW_REGISTRY_PREFIX_INVALID");
	const { MIRROR_REGISTRY_USERNAME: username, MIRROR_REGISTRY_PASSWORD: password } = env;
	assert(username && password, "PREVIEW_REGISTRY_AUTH_MISSING");
	const [host, project, ...repositoryPath] = prefix.split("/");
	const authorization = "Basic " + Buffer.from(username + ":" + password).toString("base64");
	const deleted: { name: string; digest: string }[] = [];
	let preserved = 0;

	async function request(url: string, method = "GET") {
		const response = await fetchImpl(url, { method, headers: { authorization }, redirect: "error", signal: AbortSignal.timeout(30_000) });
		if (response.status === 404) return undefined;
		assert(response.status === 200, "PREVIEW_REGISTRY_REQUEST_FAILED");
		return response;
	}

	for (const name of previewImageNames) {
		const repository = [...repositoryPath, "preview", "p1", name].join("/");
		const base = `https://${host}/api/v2.0/projects/${project}/repositories/${encodeURIComponent(encodeURIComponent(repository))}/artifacts`;
		const candidates: string[] = [];
		for (let page = 1; ; page++) {
			const listing = await request(`${base}?page=${page}&page_size=100&with_tag=true`);
			if (!listing) break;
			const artifacts: Artifact[] = await listing.json();
			assert(Array.isArray(artifacts) && artifacts.length <= 100, "PREVIEW_REGISTRY_LIST_INVALID");
			for (const artifact of artifacts) {
				assert(typeof artifact?.digest === "string" && digestPattern.test(artifact.digest), "PREVIEW_REGISTRY_DIGEST_INVALID");
				if (hasOnlyMirrorTag(artifact)) candidates.push(artifact.digest);
				else preserved++;
			}
			if (artifacts.length < 100) break;
		}

		// Finish paging before removing entries, then recheck every candidate for aliases.
		for (const digest of candidates) {
			const target = base + "/" + digest;
			const current = await request(target + "?with_tag=true");
			if (!current) continue;
			const artifact: Artifact = await current.json();
			assert(artifact.digest === digest, "PREVIEW_REGISTRY_DIGEST_MISMATCH");
			if (!hasOnlyMirrorTag(artifact)) {
				preserved++;
				continue;
			}
			const removed = await request(target, "DELETE");
			assert(!await request(target + "?with_tag=true"), "PREVIEW_REGISTRY_DELETE_UNCONFIRMED");
			if (removed) deleted.push({ name, digest });
		}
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
