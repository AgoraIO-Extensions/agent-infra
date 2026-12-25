export type PreviewSlot = "p1" | "p2" | "p3" | "p4" | "p5";

export function isPreviewSlot(value: unknown): value is PreviewSlot {
	return value === "p1" || value === "p2" || value === "p3" || value === "p4" || value === "p5";
}

export function previewSlot(value: unknown = "p1"): PreviewSlot {
	if (isPreviewSlot(value)) return value;
	throw new Error("PREVIEW_SLOT_INVALID");
}

export function previewNamespace(slot: PreviewSlot) {
	return "agent-infra-preview-" + slot;
}

export function matchesInstalledPreviewSlot(value: unknown, slot: PreviewSlot) {
	return value === slot || (slot === "p1" && value === undefined);
}

export function matchesPreviewCandidateInstallation(
	target: { slot: string; clusterUid: string; namespaceUid: string; installationId: string },
	installation: { slot: string; clusterUid: string; namespaceUid?: string; installationId?: string },
) {
	return target.slot === installation.slot && target.clusterUid === installation.clusterUid &&
		target.namespaceUid === installation.namespaceUid && target.installationId === installation.installationId;
}

/** p3's pre-image check identifies the configuration independently of its Git base, even with no browser site. */
export function previewSiteCheck(
	slot: PreviewSlot, raw: string | undefined,
	expected?: { configurationVersion?: string; configurationSha256?: string },
) {
	if (slot !== "p3") return raw;
	const { site, version, digest } = p3SiteProjection(raw);
	if (expected && (version !== expected.configurationVersion || digest !== expected.configurationSha256))
		throw new Error("PREVIEW_BROWSER_SITE_INVALID");
	return site;
}

// The protected precheck can shorten Prepare's window with the expiry of
// the measured package. It cannot grant authority or replace a scope read.
export function p3SiteProjection(raw: string | undefined) {
	const [site, version, digest, bound, ...rest] = (raw ?? "").split("~");
	const [until, reviewId, ...extra] = bound?.split(".") ?? [];
	if (!site || !version || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(version) ||
		!digest || !/^[a-f0-9]{64}$/u.test(digest) || rest.length ||
		(bound !== undefined && (extra.length || !/^[1-9]\d{12}$/u.test(until ?? "") || !/^[a-f0-9]{64}$/u.test(reviewId ?? "") ||
			!/^[1-9]\d{0,15}\/1\/none\/install\/51381248649\/[a-f0-9]{64}\/[a-f0-9]{64}$/u.test(site))))
		throw new Error("PREVIEW_BROWSER_SITE_INVALID");
	return { site, version, digest, reviewId, until: until === undefined ? undefined : Number(until) };
}
