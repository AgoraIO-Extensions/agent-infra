import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	deriveRetainedTemplateReleases,
	retainedRecordName,
	templateReleaseBytes,
	writeRetainedTemplateReleases,
} from "../deploy/ack/retained-template-releases.ts";

const sha = (char) => char.repeat(40);
const reviewedSha = sha("1");
const recordedSha = sha("2");
const deployedSha = sha("3");
const selectedSha = sha("4");
const requiredPath = `releases/templates-required/${reviewedSha}.json`;
const path = (commitSha) => `releases/templates/${commitSha}.json`;

function release(commitSha, char) {
	const image = (name, n) => ({
		repository: `ghcr.io/agoraio-extensions/agent-infra/agent-runtime-${name}`,
		digest: `sha256:${`${char}${n}`.repeat(32)}`,
	});
	return {
		schemaVersion: 1,
		commitSha,
		platform: "linux/amd64",
		images: {
			codex: image("codex", 1),
			claude: image("claude", 2),
			opencode: image("opencode", 3),
			pi: image("pi", 4),
		},
	};
}

// `helm get values -o json` returns every map with sorted keys.
function sorted(value) {
	if (Array.isArray(value)) return value.map(sorted);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.keys(value)
			.sort()
			.map((key) => [key, sorted(value[key])]),
	);
}

const pretty = (value) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const laneValue = (images) => ({
	schemaVersion: 1,
	environment: "prod",
	namespace: "agent-infra",
	release: "agent-infra",
	images,
	standardTemplateRegistry: { repositories: ["fixture"] },
});
const reviewedImages = {
	pullPrefix: "registry.invalid/fixture",
	requiredRetainedTemplateBindings: requiredPath,
	retainedTemplateReleases: [path(reviewedSha)],
};
const record = (...releases) => pretty({ schemaVersion: 1, releases });

test("the deployed template release is appended after the reviewed list", () => {
	const deployed = release(deployedSha, "a");
	const derived = deriveRetainedTemplateReleases({
		lane: pretty(laneValue(reviewedImages)),
		deployed: sorted(deployed),
		selectedSha,
	});
	assert.deepEqual(
		derived.lane,
		pretty(
			laneValue({
				...reviewedImages,
				retainedTemplateReleases: [path(reviewedSha), path(deployedSha)],
			}),
		),
	);
	assert.deepEqual(derived.releases, [
		{
			path: path(deployedSha),
			commitSha: deployedSha,
			bytes: pretty(deployed),
		},
	]);
	assert.deepEqual(derived.record, record(deployed));
	assert.deepEqual(templateReleaseBytes(sorted(deployed)), pretty(deployed));
});

test("nothing is derived when the deployed release is already listed", () => {
	assert.equal(
		deriveRetainedTemplateReleases({
			lane: pretty(laneValue(reviewedImages)),
			deployed: release(reviewedSha, "a"),
			selectedSha,
		}),
		undefined,
	);
});

test("recorded releases come first and listed ones are skipped", () => {
	const recorded = release(recordedSha, "b");
	const deployed = release(deployedSha, "a");
	const derived = deriveRetainedTemplateReleases({
		lane: pretty(laneValue(reviewedImages)),
		record: record(recorded, release(reviewedSha, "c")),
		deployed,
		selectedSha,
	});
	assert.deepEqual(JSON.parse(derived.lane).images.retainedTemplateReleases, [
		path(reviewedSha),
		path(recordedSha),
		path(deployedSha),
	]);
	assert.deepEqual(
		derived.releases.map((entry) => entry.commitSha),
		[recordedSha, deployedSha],
	);
	assert.deepEqual(derived.record, record(recorded, deployed));
});

test("the selected App source is never retained", () => {
	const recorded = release(recordedSha, "b");
	const redeploy = deriveRetainedTemplateReleases({
		lane: pretty(laneValue(reviewedImages)),
		record: record(recorded),
		deployed: release(selectedSha, "a"),
		selectedSha,
	});
	assert.deepEqual(redeploy.record, record(recorded));
	assert.deepEqual(
		deriveRetainedTemplateReleases({
			lane: pretty(laneValue(reviewedImages)),
			record: record(release(selectedSha, "b"), recorded),
			deployed: release(deployedSha, "a"),
			selectedSha,
		}).record,
		record(recorded, release(deployedSha, "a")),
	);
});

test("an absent list is created and a present malformed list is left to the private gate", () => {
	const deployed = release(deployedSha, "a");
	const { pullPrefix } = reviewedImages;
	assert.deepEqual(
		deriveRetainedTemplateReleases({
			lane: pretty(laneValue({ pullPrefix })),
			deployed,
			selectedSha,
		}).lane,
		pretty(
			laneValue({ pullPrefix, retainedTemplateReleases: [path(deployedSha)] }),
		),
	);
	for (const retainedTemplateReleases of ["x", [1], null])
		assert.equal(
			deriveRetainedTemplateReleases({
				lane: pretty(laneValue({ pullPrefix, retainedTemplateReleases })),
				deployed,
				selectedSha,
			}),
			undefined,
		);
});

test("an invalid record or deployed release fails with a fixed code", () => {
	const valid = release(recordedSha, "b");
	const variants = [
		Buffer.from("not json"),
		Buffer.from(JSON.stringify({ schemaVersion: 2, releases: [valid] })),
		Buffer.from(JSON.stringify({ schemaVersion: 1, releases: [] })),
		Buffer.from(JSON.stringify({ schemaVersion: 1, releases: valid })),
		record({ ...valid, images: { ...valid.images, pi: undefined } }),
		record({
			...valid,
			images: {
				...valid.images,
				pi: { ...valid.images.pi, repository: "registry.invalid/pi" },
			},
		}),
		record({
			...valid,
			images: {
				...valid.images,
				codex: { ...valid.images.codex, digest: "sha256:short" },
			},
		}),
		record(valid, release(recordedSha, "c")),
	];
	for (const bytes of variants)
		assert.throws(
			() =>
				deriveRetainedTemplateReleases({
					lane: pretty(laneValue(reviewedImages)),
					record: bytes,
					deployed: release(deployedSha, "a"),
					selectedSha,
				}),
			/^Error: DEPLOY_RETAINED_TEMPLATES_INVALID$/u,
		);
	assert.throws(
		() =>
			deriveRetainedTemplateReleases({
				lane: pretty(laneValue(reviewedImages)),
				deployed: { ...release(deployedSha, "a"), platform: "linux/arm64" },
				selectedSha,
			}),
		/DEPLOY_RETAINED_TEMPLATES_INVALID/u,
	);
});

function checkout(t) {
	const root = mkdtempSync(join(tmpdir(), "retained-templates-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "environments/prod"), { recursive: true });
	mkdirSync(join(root, "releases/templates"), { recursive: true });
	mkdirSync(join(root, ".secrets/prod/release-config", selectedSha), {
		recursive: true,
	});
	writeFileSync(
		join(root, "environments/prod/lane.json"),
		pretty(laneValue(reviewedImages)),
	);
	return root;
}

test("the writer adds missing files, keeps reviewed ones and records the derivation", (t) => {
	const root = checkout(t);
	const reviewed = Buffer.from("reviewed bytes\n");
	writeFileSync(join(root, path(recordedSha)), reviewed);
	const derived = deriveRetainedTemplateReleases({
		lane: readFileSync(join(root, "environments/prod/lane.json")),
		record: record(release(recordedSha, "b")),
		deployed: release(deployedSha, "a"),
		selectedSha,
	});
	const recordFile = join(
		root,
		".secrets/prod/release-config",
		selectedSha,
		retainedRecordName,
	);
	assert.equal(
		writeRetainedTemplateReleases(root, selectedSha, derived),
		createHash("sha256").update(derived.record).digest("hex"),
	);
	assert.deepEqual(readFileSync(join(root, path(recordedSha))), reviewed);
	assert.deepEqual(
		readFileSync(join(root, path(deployedSha))),
		pretty(release(deployedSha, "a")),
	);
	assert.deepEqual(readFileSync(recordFile), derived.record);
	assert.deepEqual(
		readFileSync(join(root, "environments/prod/lane.json")),
		derived.lane,
	);
	rmSync(join(root, path(deployedSha)));
	writeFileSync(join(root, "environments/prod/lane.json"), "unchanged");
	assert.throws(
		() => writeRetainedTemplateReleases(root, selectedSha, derived),
		/DEPLOY_RETAINED_TEMPLATES_INVALID/u,
	);
	assert.equal(existsSync(join(root, path(deployedSha))), false);
	assert.equal(
		readFileSync(join(root, "environments/prod/lane.json"), "utf8"),
		"unchanged",
	);
});

test("rollback docs revert a deployment repository commit only when the rolled-back version has one", () => {
	const condition = "仅当被回滚的版本确有部署仓库提交时";
	for (const file of [
		"deploy/ack/PRODUCTION-DEPLOY.md",
		"docs/architecture/SPEC-ai-native-development-workflow.md",
	]) {
		const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
		const reverts = text.match(/[^\n]*在部署仓库 revert[^\n]*/gu) ?? [];
		assert.ok(reverts.length > 0, file);
		for (const line of reverts)
			assert.ok(line.includes(condition), `${file}: ${line}`);
	}
});
