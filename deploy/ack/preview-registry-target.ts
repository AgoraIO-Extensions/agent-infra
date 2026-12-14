import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PreviewRegistryTargetFailure, readPreviewRegistryBinding } from "./preview-deployment-inputs.ts";
import { previewSlot } from "./preview-slot.ts";
import { previewRun } from "./preview-status.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const path = ".github/workflows/prepare-preview-images.yml";

export function resolvePreviewRegistryTarget(env: NodeJS.ProcessEnv) {
	const invalid = "PREVIEW_REGISTRY_ORIGIN_INVALID";
	assert(env.GITHUB_REPOSITORY === repository && env.GITHUB_REF === "refs/heads/main" &&
		env.GITHUB_REF_PROTECTED === "true" && env.GITHUB_WORKFLOW_REF === repository + "/" + path + "@refs/heads/main" &&
		env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.RUNNER_TEMP, invalid);
	const writer = previewRun(env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT);
	const { inputs } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8"));
	const slot = previewSlot(inputs?.slot);
	const sourceSha = env.PREVIEW_SHA;
	assert(sourceSha && /^[a-f0-9]{40}$/u.test(sourceSha) && sourceSha === inputs?.source_sha, invalid);
	return { ...readPreviewRegistryBinding(slot, env, { run: writer.runId, attempt: writer.attempt }), sourceSha };
}

if (import.meta.main) {
	try {
		const binding = resolvePreviewRegistryTarget(process.env);
		writeFileSync(join(process.env.RUNNER_TEMP!, "preview-registry-target.json"), JSON.stringify(binding) + "\n", { mode: 0o600 });
	} catch (error) {
		if (error instanceof PreviewRegistryTargetFailure) {
			console.error(`PREVIEW_REGISTRY_TARGET_FAILED stage=${error.stage} reason=${error.reason}`);
		} else if (error instanceof Error && ["PREVIEW_REGISTRY_ORIGIN_INVALID", "PREVIEW_RUN_INVALID", "PREVIEW_SLOT_INVALID"].includes(error.message)) {
			console.error(`PREVIEW_REGISTRY_TARGET_FAILED stage=source reason=${error.message}`);
		} else {
			console.error("PREVIEW_REGISTRY_TARGET_UNAVAILABLE");
		}
		process.exitCode = 1;
	}
}
