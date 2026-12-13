// Standard template publication IDs of the production lane (workflow Spec §10.3.3). The deployment
// repository chooses which templates publish and whether the administrator entry exists; the executor
// chooses the IDs from the release version, so one tag always yields the same IDs.

export const publicationTemplates = ["claude", "codex", "opencode", "pi"] as const;

export type PublicationIdSelection = {
	values: {
		automaticTemplatePublication: { publicationIds: Record<string, string> };
		publicationAdminIngress?: { publicationIds: string[] };
	};
	publicationIds: Record<string, string>;
	changed: string[];
};

type Release = { manifests?: Record<string, { images?: Record<string, { digest?: unknown } | undefined> } | undefined> };

const versionPattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const idPattern = /^[A-Za-z0-9_-]{1,128}$/u;
const plain = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const set = (value: unknown) =>
	(Array.isArray(value) && value.length > 0) || (plain(value) && Object.keys(value).length > 0);

/** `v0.1.26` + `codex` → `v0-1-26-codex`. */
export function publicationIdFor(version: string, templateId: string): string {
	if (typeof version !== "string" || !versionPattern.test(version) || !(publicationTemplates as readonly string[]).includes(templateId))
		throw new Error("DEPLOY_PUBLICATION_IDS_INVALID");
	const id = `${version.replaceAll(".", "-")}-${templateId}`;
	if (!idPattern.test(id)) throw new Error("DEPLOY_PUBLICATION_IDS_INVALID");
	return id;
}

const templateDigest = (release: unknown, templateId: string) => {
	const manifests = plain(release) ? release.manifests : undefined;
	const templates = plain(manifests) ? manifests["templates-amd64"] : undefined;
	const images = plain(templates) ? templates.images : undefined;
	const image = plain(images) ? images[templateId] : undefined;
	return plain(image) && typeof image.digest === "string" ? image.digest : undefined;
};

/**
 * Selects the IDs for the templates the deployment repository publishes. A template whose image differs from
 * the deployed revision gets the version's ID; an unchanged one keeps the deployed ID. Returns undefined when the
 * deployment repository's values decide, as before: publication off, a staged or successor binding, a first
 * installation, or a deployed revision without its release receipt.
 */
export function selectPublicationIds(input: {
	version?: string;
	environment: { automaticTemplatePublication?: unknown; publicationAdminIngress?: unknown };
	deployed: unknown;
	release: Release;
}): PublicationIdSelection | undefined {
	const policy = input.environment.automaticTemplatePublication;
	if (!plain(policy) || policy.enabled !== true || set(policy.bootstrapPrepareIds) || set(policy.successorOf) || !plain(policy.publicationIds))
		return undefined;
	const deployed = plain(input.deployed) ? input.deployed : undefined;
	const deployedRelease = deployed?.deploymentRelease;
	const deployedManifests = plain(deployedRelease) ? deployedRelease.manifests : undefined;
	const deployedTemplates = plain(deployedManifests) ? deployedManifests["templates-amd64"] : undefined;
	if (!plain(deployedTemplates) || !plain(deployedTemplates.images)) return undefined;
	const deployedPolicy = deployed?.automaticTemplatePublication;
	const deployedIds = plain(deployedPolicy) && plain(deployedPolicy.publicationIds) ? deployedPolicy.publicationIds : {};
	const publicationIds: Record<string, string> = {};
	const changed: string[] = [];
	for (const templateId of publicationTemplates) {
		if (!Object.hasOwn(policy.publicationIds, templateId)) continue;
		const before = templateDigest(deployedRelease, templateId);
		const after = templateDigest(input.release, templateId);
		if (before === undefined || after === undefined) continue;
		if (before !== after) {
			publicationIds[templateId] = publicationIdFor(input.version ?? "", templateId);
			changed.push(templateId);
		} else if (typeof deployedIds[templateId] === "string") publicationIds[templateId] = deployedIds[templateId];
	}
	if (!Object.keys(publicationIds).length) return undefined;
	const admin = changed.length > 0 && plain(input.environment.publicationAdminIngress)
		? { publicationAdminIngress: { publicationIds: changed.map(templateId => publicationIds[templateId]!) } }
		: {};
	return { values: { automaticTemplatePublication: { publicationIds }, ...admin }, publicationIds, changed };
}
