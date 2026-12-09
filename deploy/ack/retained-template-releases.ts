import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Retained template releases of the production lane (workflow Spec §10.3 「部署输入」). The private
// Registry admission and ImageCache cap read `environments/prod/lane.json`
// `images.retainedTemplateReleases` and each listed `releases/templates/<SHA>.json`. Before rendering,
// the executor appends the releases recorded by the deployed revision and that revision's own
// template release, writes their files in its checkout and records the appended releases next to
// this release's image bindings, so the next release carries them on. Errors carry only fixed codes.

export const retainedRecordName = "retained-template-releases.json";
// Same key order as the deployment repository's hand-written files.
const templates: Record<string, string> = {
	codex: "agent-runtime-codex",
	claude: "agent-runtime-claude",
	opencode: "agent-runtime-opencode",
	pi: "agent-runtime-pi",
};
const sha40 = /^[a-f0-9]{40}$/u;
const digestPattern = /^sha256:[a-f0-9]{64}$/u;

type Image = { repository: string; digest: string };
type TemplateRelease = { schemaVersion: 1; commitSha: string; platform: "linux/amd64"; images: Record<string, Image> };
export type RetainedTemplateReleases = { lane: Buffer; record: Buffer; releases: { path: string; commitSha: string; bytes: Buffer }[] };

const invalid = () => new Error("DEPLOY_RETAINED_TEMPLATES_INVALID");
const plain = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, keys: string[]) =>
	Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const pretty = (value: unknown) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const releasePath = (commitSha: string) => `releases/templates/${commitSha}.json`;
const decode = (bytes: Uint8Array) => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;

function templateRelease(value: unknown): TemplateRelease {
	if (!plain(value) || !exactKeys(value, ["schemaVersion", "commitSha", "platform", "images"]) || value.schemaVersion !== 1 ||
		typeof value.commitSha !== "string" || !sha40.test(value.commitSha) || value.platform !== "linux/amd64" ||
		!plain(value.images) || !exactKeys(value.images, Object.keys(templates)))
		throw invalid();
	const images: Record<string, Image> = {};
	for (const [id, name] of Object.entries(templates)) {
		const image = value.images[id];
		if (!plain(image) || !exactKeys(image, ["repository", "digest"]) ||
			image.repository !== `ghcr.io/agoraio-extensions/agent-infra/${name}` || typeof image.digest !== "string" || !digestPattern.test(image.digest))
			throw invalid();
		images[id] = { repository: image.repository, digest: image.digest };
	}
	return { schemaVersion: 1, commitSha: value.commitSha, platform: "linux/amd64", images };
}

/** The bytes of `releases/templates/<commitSha>.json` for one template release, in any input key order. */
export const templateReleaseBytes = (manifest: unknown): Buffer => pretty(templateRelease(manifest));

function recordReleases(bytes: Uint8Array): TemplateRelease[] {
	let value: unknown;
	try {
		value = decode(bytes);
	} catch {
		throw invalid();
	}
	if (!plain(value) || !exactKeys(value, ["schemaVersion", "releases"]) || value.schemaVersion !== 1 ||
		!Array.isArray(value.releases) || value.releases.length === 0)
		throw invalid();
	const releases = value.releases.map(templateRelease);
	if (new Set(releases.map(release => release.commitSha)).size !== releases.length) throw invalid();
	return releases;
}

/**
 * Appends, after the deployment repository's list, the releases recorded by the deployed revision
 * and the deployed revision's template release. Listed releases and the selected App source are
 * skipped; nothing is removed. Returns undefined when nothing is appended or the list is malformed.
 */
export function deriveRetainedTemplateReleases(input: { lane: Uint8Array; record?: Uint8Array; deployed?: unknown; selectedSha: string }): RetainedTemplateReleases | undefined {
	const carried = input.record ? recordReleases(input.record) : [];
	let lane: unknown;
	try {
		lane = decode(input.lane);
	} catch {
		throw invalid();
	}
	if (!plain(lane) || (lane.images !== undefined && !plain(lane.images))) return undefined;
	const images = (lane.images ?? {}) as Record<string, unknown>;
	const list = Object.hasOwn(images, "retainedTemplateReleases") ? images.retainedTemplateReleases : [];
	// The private gate keeps rejecting a malformed list as today.
	if (!Array.isArray(list) || list.some(path => typeof path !== "string")) return undefined;
	const listed = new Set<unknown>(list);
	const appended: TemplateRelease[] = [];
	const skip = (commitSha: unknown) => commitSha === input.selectedSha || (typeof commitSha === "string" && listed.has(releasePath(commitSha)));
	const append = (release: TemplateRelease) => {
		listed.add(releasePath(release.commitSha));
		appended.push(release);
	};
	for (const release of carried) if (!skip(release.commitSha)) append(release);
	const deployed = input.deployed;
	if (deployed !== undefined && !skip(plain(deployed) ? deployed.commitSha : undefined)) append(templateRelease(deployed));
	if (!appended.length) return undefined;
	const paths = appended.map(release => releasePath(release.commitSha));
	return {
		lane: pretty({ ...lane, images: { ...images, retainedTemplateReleases: [...list, ...paths] } }),
		record: pretty({ schemaVersion: 1, releases: appended }),
		releases: appended.map((release, index) => ({ path: paths[index]!, commitSha: release.commitSha, bytes: pretty(release) })),
	};
}

/**
 * Writes the derived releases into the checkout rooted at `agent-infra/`: missing template files,
 * the record under this release's `.secrets/prod/release-config/<SHA>/`, then `lane.json`.
 * An existing template file is used unchanged. Returns the record's SHA-256.
 */
export function writeRetainedTemplateReleases(root: string, selectedSha: string, derived: RetainedTemplateReleases): string {
	const directory = (path: string) => {
		const entry = lstatSync(path, { throwIfNoEntry: false });
		if (!entry) mkdirSync(path, { mode: 0o700 });
		else if (!entry.isDirectory()) throw invalid();
	};
	const lane = join(root, "environments", "prod", "lane.json");
	const releaseConfig = join(root, ".secrets", "prod", "release-config", selectedSha);
	const record = join(releaseConfig, retainedRecordName);
	if (!sha40.test(selectedSha) || !lstatSync(lane).isFile() || lstatSync(record, { throwIfNoEntry: false })) throw invalid();
	for (const path of ["releases", "releases/templates"]) directory(join(root, path));
	for (const release of derived.releases) {
		const file = join(root, release.path);
		if (!lstatSync(file, { throwIfNoEntry: false })) writeFileSync(file, release.bytes, { mode: 0o600, flag: "wx" });
	}
	for (const path of [join(root, ".secrets", "prod", "release-config"), releaseConfig]) directory(path);
	writeFileSync(record, derived.record, { mode: 0o600, flag: "wx" });
	writeFileSync(lane, derived.lane);
	return createHash("sha256").update(derived.record).digest("hex");
}
