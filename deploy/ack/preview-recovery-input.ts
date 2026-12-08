import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isPreviewSlot } from "./preview-slot.ts";
import { previewSource } from "./preview-status.ts";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

export function previewRecoveryTarget(inputs: Record<string, unknown>) {
	const input = inputs.recovery_target;
	if (input === undefined || input === "") return;
	const invalid = "PREVIEW_RECOVERY_INPUT_INVALID";
	assert(typeof input === "string" && inputs.command === "deploy" && isPreviewSlot(inputs.slot) &&
		[undefined, false, "false"].includes(inputs.replace as boolean | string | undefined) && !inputs.confirm_slot, invalid);
	const [namespaceUid, markerUid, resourceVersion, extra] = input.split("/");
	assert(extra === undefined && namespaceUid && markerUid && resourceVersion &&
		uuid.test(namespaceUid) && uuid.test(markerUid) && /^[1-9]\d{0,30}$/u.test(resourceVersion), invalid);
	return { namespaceUid, markerUid, resourceVersion };
}

export type PreviewRecoveryTarget = NonNullable<ReturnType<typeof previewRecoveryTarget>>;

export function previewRecoveryBinding(inputs: Record<string, unknown>, executor: string | undefined) {
	const target = previewRecoveryTarget(inputs);
	if (!target) return;
	assert(/^[a-f0-9]{40}$/u.test(executor ?? ""), "PREVIEW_RECOVERY_INPUT_INVALID");
	const { branch, sourceSha } = previewSource(inputs.branch, inputs.source_sha);
	return { ...target, branchSha256: createHash("sha256").update(branch).digest("hex"), sourceSha, executor };
}
