import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { previewNamespace, previewSlot, type PreviewSlot } from "./preview-slot.ts";
import { completedAttempt, hostedWriter } from "./preview-slot-writer.ts";

type Action = "recover" | "hold" | "ready" | "closing" | "release";
type Target = { slot: PreviewSlot; namespace: string; uid: string; installationId: string; previousUid?: string; resourceVersion?: string };

export function fencePreviewNamespace(
	action: Action,
	target: Target,
	env: NodeJS.ProcessEnv,
	kube: (args: string[]) => string,
) {
	const invalid = "PREVIEW_NAMESPACE_FENCE_FAILED";
	const { slot, namespace, uid, installationId, previousUid } = target;
	const writer = hostedWriter(env);
	const { inputs } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8"));
	assert(previewSlot(inputs?.slot) === slot && namespace === previewNamespace(slot) && uid && installationId, invalid);
	assert(["recover", "hold", "ready", "closing", "release"].includes(action), invalid);

	const key = "agent-infra.agora.io/";
	const bootstrapOwner = key + slot + "-bootstrap-attempt";
	const creator = key + slot + "-created-attempt";
	const predecessor = key + slot + "-previous-uid";
	const finalizer = key + slot + "-bootstrap";
	const destroying = key + slot + "-destroy-uid";
	const output = kube(["get", "namespace", namespace, ...(action === "release" ? ["--ignore-not-found"] : []), "-o", "json"]);
	if (!output && action === "release") return;
	const { metadata } = JSON.parse(output);
	assert(metadata?.name === namespace && metadata.uid === uid && metadata.resourceVersion &&
		metadata.labels?.[key + "environment"] === slot && metadata.labels[key + "bootstrap-id"] === installationId &&
		(action === "release" || !metadata.deletionTimestamp), invalid);
	assert(!target.resourceVersion || (action === "hold" && metadata.resourceVersion === target.resourceVersion), invalid);

	const closing = metadata.annotations?.[destroying];
	assert((action !== "hold" && action !== "ready") || !closing, invalid);
	const attempt = writer.runId + "/" + writer.attempt;
	const prior = metadata.annotations?.[bootstrapOwner];
	const before: string[] = metadata.finalizers ?? [];
	const held = before.includes(finalizer);
	function canTake(owner: string | undefined) {
		if (!owner || owner === attempt) return true;
		const parts = /^([1-9][0-9]{0,15})\/([1-9][0-9]{0,8})$/u.exec(owner);
		return !!parts && completedAttempt(parts[1]!, parts[2]!, undefined, slot);
	}

	if (action === "recover") {
		const source = metadata.annotations?.[creator];
		assert(previousUid && metadata.annotations?.[predecessor] === previousUid && source &&
			canTake(source) && canTake(prior) && !closing && held &&
			metadata.labels[key + "preview-status"] === "initializing", invalid);
		return;
	}
	if (action === "hold" || action === "closing") assert(canTake(prior), invalid);
	if (action === "ready") assert(prior === attempt && held, invalid);

	const after = action === "hold" || action === "closing"
		? [...new Set([...before, finalizer])]
		: before.filter(value => value !== finalizer);
	const patch: { op: "test" | "add"; path: string; value: unknown }[] = [
		{ op: "test", path: "/metadata/uid", value: uid },
		{ op: "test", path: "/metadata/resourceVersion", value: metadata.resourceVersion },
	];
	if (before.length !== after.length) patch.push({ op: "add", path: "/metadata/finalizers", value: after });
	const annotations = { ...metadata.annotations };
	if (action === "hold") annotations[bootstrapOwner] = attempt;
	else delete annotations[bootstrapOwner];
	if (action === "closing") annotations[destroying] = uid;
	if (prior !== annotations[bootstrapOwner] || closing !== annotations[destroying]) {
		patch.push({ op: "add", path: "/metadata/annotations", value: annotations });
	}
	if (action === "ready") patch.push({ op: "add", path: "/metadata/labels/agent-infra.agora.io~1preview-status", value: "ready" });
	if (patch.length <= 2) return;
	try {
		kube(["patch", "namespace", namespace, "--type=json", "-p", JSON.stringify(patch), "-o", "name"]);
	} catch (error) {
		if (!target.resourceVersion) throw error;
		// Follow up on the original namespace only after the protected recovery's first normal write.
		try {
			const live = JSON.parse(kube(["get", "namespace", namespace, "-o", "json"])).metadata;
			if (live?.name === namespace && live.uid === uid && live.resourceVersion && live.resourceVersion !== target.resourceVersion &&
				!live.deletionTimestamp && isDeepStrictEqual(live.labels, metadata.labels) &&
				isDeepStrictEqual(live.annotations, annotations) && isDeepStrictEqual(live.finalizers, after)) return;
		} catch {
			// Preserve uncertainty when the original namespace cannot be read back.
		}
		throw new Error("PREVIEW_RECOVERY_FIRST_WRITE_UNKNOWN");
	}
}
