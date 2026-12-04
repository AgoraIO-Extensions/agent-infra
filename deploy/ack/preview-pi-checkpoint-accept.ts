import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	acceptPreviewPiCheckpointPodLoss,
	previewPiCheckpointSample,
} from "./pi-checkpoint-pod-loss.ts";
import { piCheckpointSqlPath } from "./pi-checkpoint-readonly.ts";
import { deployedPreviewRevision } from "./preview-installation.ts";
import {
	installedManifestImages,
	installedPreviewRelease,
} from "./preview-release.ts";
import { main as previewStatus } from "./preview-status.ts";

export async function acceptPreviewPiCheckpointIfSelected({
	slot,
	selectedSha256,
	releaseFile,
	env,
	kube,
	journal,
}: {
	slot: { laneRoot: string; kubeconfig: string };
	selectedSha256?: string;
	releaseFile: string;
	env: NodeJS.ProcessEnv;
	kube: (args: string[]) => string;
	journal: (entry: string) => void;
}) {
	if (selectedSha256 === undefined) return undefined;
	try {
		const material = join(
			slot.laneRoot,
			".secrets/p1/material/task-acceptance.json",
		);
		const sample = previewPiCheckpointSample(
			JSON.parse(readFileSync(material, "utf8")),
			selectedSha256,
		);
		const state = previewStatus("status", env);
		assert(
			"state" in state &&
				state.state === "deployed" &&
				state.sourceSha === sample.binding.sourceSha &&
				state.revision === sample.binding.revision &&
				state.revision === deployedPreviewRevision(slot) &&
				state.branchSha256 &&
				state.sourceRun,
			"PI_CHECKPOINT_POD_LOSS_DEPLOYMENT_MISMATCH",
		);
		const namespaceUid = kube([
			"get",
			"namespace",
			"agent-infra-preview-p1",
			"-o",
			"jsonpath={.metadata.uid}",
		]);
		assert(
			namespaceUid === sample.binding.namespaceUid,
			"PI_CHECKPOINT_POD_LOSS_NAMESPACE_MISMATCH",
		);
		installedPreviewRelease(releaseFile, state, env);
		const release = JSON.parse(readFileSync(releaseFile, "utf8"));
		const pi = installedManifestImages(release.manifests, state.sourceSha).find(
			(image) => image.name === "agent-runtime-pi",
		);
		assert(
			pi?.digest === sample.binding.hostImageDigest,
			"PI_CHECKPOINT_POD_LOSS_IMAGE_MISMATCH",
		);
		const outcome = await acceptPreviewPiCheckpointPodLoss(sample, {
			env,
			kubeconfig: slot.kubeconfig,
			sqlMaterial: readFileSync(join(slot.laneRoot, piCheckpointSqlPath)),
			deployed: {
				namespaceUid,
				sourceSha: state.sourceSha,
				revision: state.revision,
			},
			journal,
		});
		return { revision: state.revision, sourceSha: state.sourceSha, outcome };
	} catch (error) {
		const code =
			error instanceof Error &&
			/^PI_CHECKPOINT_POD_LOSS_[A-Z_]+$/u.test(error.message)
				? error.message
				: "PI_CHECKPOINT_POD_LOSS_UNCONFIRMED";
		journal(JSON.stringify({ phase: "failed", code }));
		throw new Error("PREVIEW_PI_CHECKPOINT_POD_LOSS_FAILED");
	}
}
