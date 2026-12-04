import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { validatePreviewRun, validatePublicationRun } from "../release/image-mirror.ts";
import { readPreviewRegistryBinding } from "./preview-deployment-inputs.ts";
import { previewSlot } from "./preview-slot.ts";
import { previewRun } from "./preview-status.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const path = ".github/workflows/mirror-images.yml";

export async function resolvePreviewRegistryTarget(env: NodeJS.ProcessEnv, fetchImpl = fetch) {
	const invalid = "PREVIEW_REGISTRY_ORIGIN_INVALID";
	assert(env.GITHUB_REPOSITORY === repository && env.GITHUB_REF === "refs/heads/main" &&
		env.GITHUB_REF_PROTECTED === "true" && env.GITHUB_WORKFLOW_REF === repository + "/" + path + "@refs/heads/main" &&
		["workflow_run", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME ?? "") && env.GH_TOKEN, invalid);
	const writer = previewRun(env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT);
	const origin = previewRun(env.PUBLISH_RUN_ID, env.PUBLISH_ATTEMPT);
	const response = await fetchImpl(
		`https://api.github.com/repos/${repository}/actions/runs/${origin.runId}/attempts/${origin.attempt}`, {
			headers: { authorization: "Bearer " + env.GH_TOKEN, accept: "application/vnd.github+json",
				"x-github-api-version": "2026-03-10" },
			redirect: "error", signal: AbortSignal.timeout(30_000),
		});
	assert(response.ok, invalid);
	const metadata = await response.json() as { path?: string; display_title: string };
	if (metadata.path?.split("@")[0] === ".github/workflows/publish-images.yml") {
		validatePublicationRun(metadata, origin.runId, origin.attempt);
		return;
	}
	validatePreviewRun(metadata, origin.runId, origin.attempt);
	const slot = previewSlot(metadata.display_title.slice("preview-images | ".length));
	return readPreviewRegistryBinding(slot, env, { run: writer.runId, attempt: writer.attempt });
}

if (import.meta.main) {
	try {
		assert(process.env.GITHUB_OUTPUT, "PREVIEW_REGISTRY_ORIGIN_INVALID");
		const binding = await resolvePreviewRegistryTarget(process.env);
		if (binding) appendFileSync(process.env.GITHUB_OUTPUT, "registry_binding=" + JSON.stringify(binding) + "\n");
	} catch (error) {
		const message = error instanceof Error ? error.message : "";
		console.error(/^PREVIEW_[A-Z_]+$/u.test(message) ? message : "PREVIEW_REGISTRY_TARGET_UNAVAILABLE");
		process.exitCode = 1;
	}
}
