import assert from "node:assert/strict";
import type { PreviewSlot } from "./preview-slot.ts";

import { isImageRepositoryPrefix } from "./production-image-markers.ts";
const safeName = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u;
type PullLane = {
	images?: { pullPrefix?: string; releasePullPrefix?: string; pullSecret?: string; retainedTemplateReleases?: unknown[]; requiredRetainedTemplateBindings?: unknown };
	standardTemplateRegistry?: { repositories: string[]; authentication?: { realm: string; service: string } };
};

/** Scope only the release images to the selected preview Registry. Legacy p1 uses the shared root. */
export function previewReleasePullContext<Lane extends PullLane>(lane: Lane, selected: PreviewSlot, releaseSlot: string | undefined,
	publishedPrefix = "ghcr.io/agoraio-extensions/agent-infra") {
	const scope = releaseSlot ? "/preview/" + selected : "";
	const base = lane.images?.pullPrefix;
	const repositories: unknown = lane.standardTemplateRegistry?.repositories;
	const invalidRegistry = "PREVIEW_RENDER_REGISTRY_INVALID";
	assert(isImageRepositoryPrefix(base) && !base.includes("/preview/") &&
		base !== publishedPrefix && typeof lane.images?.pullSecret === "string" && safeName.test(lane.images.pullSecret) &&
		(!scope || lane.images.releasePullPrefix === base + scope), invalidRegistry);
	const prefix = scope ? lane.images.releasePullPrefix! : base;
	const repositoryRoot = base.slice(base.indexOf("/") + 1);
	if (lane.standardTemplateRegistry || scope) {
		assert(Array.isArray(repositories) &&
			repositories.every(repo => typeof repo === "string" && repo.startsWith(repositoryRoot + "/") && !repo.includes("/preview/")), invalidRegistry);
		if (scope) {
			assert(repositories.length > 0 && Array.isArray(lane.images.retainedTemplateReleases) &&
				!lane.images.retainedTemplateReleases.length && lane.images.requiredRetainedTemplateBindings === undefined, invalidRegistry);
		}
	}
	const registry = lane.standardTemplateRegistry && (!scope ? lane.standardTemplateRegistry : {
		...lane.standardTemplateRegistry,
		repositories: (repositories as string[]).map(repo => repositoryRoot + scope + repo.slice(repositoryRoot.length)),
	});
	return { scope, prefix, registry: registry as Lane["standardTemplateRegistry"] };
}
