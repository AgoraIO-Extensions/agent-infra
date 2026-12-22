import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	assertSourceOnMain,
	copyFailureReason,
	mirrorBudgetMs,
	mirrorCommandTimeoutMs,
	mirrorImages,
	mirrorMountBudgetMs,
	mirrorMountDeclines,
	mirrorSourceReadAttempts,
	mirrorSourceReadTimeoutMs,
	mountBlob,
	parseMirrorReferences,
	parseSourcePrefixes,
	planForMirrorPublication,
	planFromAdmittedPreview,
	planFromPublication,
	planFromRun,
	summaryMarkdown,
	targetReference,
	validatePreviewRun,
	validatePublicationRun,
} from "../deploy/release/image-mirror.ts";

const sha = "a".repeat(40);
const ghcr = "ghcr.io/agoraio-extensions/agent-infra";
const digestOf = (seed) =>
	`sha256:${createHash("sha256").update(seed).digest("hex")}`;
const indexLine = (name, tag = `release-${sha}`, commitSha = sha) => {
	const indexDigest = digestOf(`${name}-index`);
	const platformDigests = {
		"linux/amd64": digestOf(`${name}-amd64`),
		"linux/arm64": digestOf(`${name}-arm64`),
	};
	return JSON.stringify({
		commitSha,
		reference: `${ghcr}/${name}:${tag}`,
		digest: indexDigest,
		indexDigest,
		platforms: platformDigests,
		platformDigests,
	});
};
const templateNames = [
	"agent-runtime-host",
	"agent-runtime-codex",
	"agent-runtime-claude",
	"agent-runtime-opencode",
	"agent-runtime-pi",
	"custom-agent-base",
];
const platformNames = [
	"web",
	"platform-api",
	"platform-worker",
	"enterprise-directory-sync",
];
test("publication mirror only selects amd64 child manifests, including single-platform indexes", () => {
	const lines = (names, mutate = () => {}) =>
		names
			.map((name) => {
				const row = JSON.parse(indexLine(name, "v1.2.3"));
				delete row.platformDigests["linux/arm64"];
				row.platforms = row.platformDigests;
				mutate(row);
				return JSON.stringify(row);
			})
			.join("\n");
	const plan = planFromPublication(
		lines(templateNames),
		lines(platformNames),
		sha,
	);
	assert.deepEqual(
		plan.images.map((image) => image.digest),
		[...templateNames, ...platformNames].map((name) =>
			digestOf(name + "-amd64"),
		),
	);
	assert.throws(() =>
		planFromPublication(
			lines(templateNames, (row) => {
				row.platformDigests = { "linux/arm64": digestOf("other") };
			}),
			lines(platformNames),
			sha,
		),
	);
});

test("the publication mirror includes the fixed receiver amd64 manifest", () => {
	const receiver = "ack-4438-receiver";
	const templates = [...templateNames, "agents-anywhere-adapter", receiver]
		.map((name) => indexLine(name))
		.join("\n");
	const plan = planFromPublication(templates, undefined, sha);
	assert.deepEqual(
		plan.images.find((image) => image.name === receiver),
		{
			name: receiver,
			digest: digestOf(receiver + "-amd64"),
			source: ghcr + "/" + receiver + "@" + digestOf(receiver + "-amd64"),
		},
	);
});
test("receiver mirror evidence requires the official source and an amd64 manifest", async () => {
	const name = "ack-4438-receiver";
	const bytes = '{"schemaVersion":2}';
	const digest = digestOf(bytes);
	const source = `${ghcr}/${name}@${digest}`;
	assert.throws(
		() => parseMirrorReferences(source),
		/MIRROR_REFERENCES_INVALID/u,
	);
	const plan = {
		schemaVersion: 1,
		status: "planned",
		sourceSha: sha,
		publication: { run: "3", attempt: "2" },
		images: [{ name, digest, source }],
	};
	const prefix = "registry.example.test/private";
	const registry = {
		manifest: () => bytes,
		copy: () => assert.fail("the exact manifest already exists"),
		platform: () => ({
			mediaType: "application/vnd.oci.image.manifest.v1+json",
			os: "linux",
			architecture: "amd64",
		}),
	};
	const receipt = await mirrorImages(plan, prefix, registry);
	assert.equal(receipt.images[0].status, "present");
	assert.deepEqual(receipt.receiverRuntime, {
		publication: plan.publication,
		prefixSha256: digestOf(prefix).slice(7),
		platform: "linux/amd64",
	});
	assert.ok(!JSON.stringify(receipt).includes(prefix));
	const invalid = await mirrorImages(plan, prefix, {
		...registry,
		platform: () => ({ ...registry.platform(), architecture: "arm64" }),
	});
	assert.equal(invalid.status, "failed");
	assert.equal(invalid.images[0].reason, "MIRROR_PLATFORM_INVALID");
});
test("the p1 writer restores only the admitted release digests after a queued destroy", async () => {
	const image = (name) => ({
		repository: ghcr + "/" + name,
		digest: digestOf(name),
	});
	const manifest = (names) => ({
		commitSha: sha,
		platform: "linux/amd64",
		images: Object.fromEntries(names.map((name) => [name, image(name)])),
	});
	const release = {
		source: {
			repository: "AgoraIO-Extensions/agent-infra",
			previewSlot: "p1",
			sha,
		},
		manifests: {
			platform: manifest(platformNames),
			templates: manifest(templateNames),
		},
	};
	const encode = (value) =>
		Buffer.from(JSON.stringify(value)).toString("base64");
	const plan = planFromAdmittedPreview(encode(release), sha);
	const target = "registry.example/project/agent";
	const stored = new Set([target + "/preview/p1/web@" + digestOf("web")]);
	const copies = [];
	const registry = {
		manifest(ref) {
			return stored.has(ref) ? ref.split("/").at(-1).split("@")[0] : undefined;
		},
		platform() {
			return {
				mediaType: "application/vnd.oci.image.manifest.v1+json",
				os: "linux",
				architecture: "amd64",
			};
		},
		copy(source, _, ref) {
			assert.equal(ref, source.replace(ghcr, target + "/preview/p1"));
			copies.push(ref);
			stored.add(ref);
		},
	};
	assert.equal((await mirrorImages(plan, target, registry)).status, "passed");
	assert.equal(copies.length, 9);
	assert.equal(
		(await mirrorImages(plan, target, registry)).images.every(
			(row) => row.status === "present",
		),
		true,
	);
	assert.equal(copies.length, 9);
	for (const mutate of [
		(v) => {
			delete v.source.previewSlot;
		},
		(v) => {
			v.source.previewSlot = "p2";
		},
		(v) => {
			v.source.sha = "c".repeat(40);
		},
		(v) => {
			v.manifests.platform.images.web.repository = ghcr + "/preview/p1/web";
		},
		(v) => {
			delete v.manifests.platform.images.web;
		},
		(v) => {
			v.manifests.templates.platform = "linux/arm64";
		},
		(v) => {
			v.manifests.platform.images.copy = image("web");
		},
	]) {
		const rejected = structuredClone(release);
		mutate(rejected);
		assert.throws(
			() => planFromAdmittedPreview(encode(rejected), sha),
			/MIRROR_PREVIEW_RELEASE_INVALID/,
		);
	}
});
test("the write queue only fills the selected preview repository", () => {
	const release = {
		source: {
			repository: "AgoraIO-Extensions/agent-infra",
			sha,
			previewSlot: "p5",
		},
		manifests: {
			all: {
				commitSha: sha,
				platform: "linux/amd64",
				images: Object.fromEntries(
					[...platformNames, ...templateNames].map((name) => [
						name,
						{ repository: ghcr + "/" + name, digest: digestOf(name) },
					]),
				),
			},
		},
	};
	const encoded = Buffer.from(JSON.stringify(release)).toString("base64");
	assert.equal(planFromAdmittedPreview(encoded, sha, "p5").previewSlot, "p5");
	for (const selected of ["p1", "p2", "prod"]) {
		assert.throws(
			() => planFromAdmittedPreview(encoded, sha, selected),
			/MIRROR_PREVIEW_RELEASE_INVALID/,
		);
	}
});

const lines = (names, ...args) =>
	names.map((name) => indexLine(name, ...args)).join("\n");
const run = {
	id: 42,
	workflow_id: 77,
	run_attempt: 1,
	status: "completed",
	conclusion: "success",
	event: "workflow_dispatch",
	head_branch: "main",
	path: ".github/workflows/publish-images.yml",
	repository: { full_name: "AgoraIO-Extensions/agent-infra" },
	head_repository: { full_name: "AgoraIO-Extensions/agent-infra" },
	display_title: `workflow_dispatch | publish-images | main | ${sha}`,
};

test("accepts only a successful trusted publication run", () => {
	assert.equal(validatePublicationRun(run, "42", "1"), sha);
	for (const change of [
		{ conclusion: "failure" },
		{ run_attempt: 2 },
		{ head_repository: { full_name: "fork/agent-infra" } },
		{ path: ".github/workflows/ci.yml" },
		{ event: "pull_request" },
		{ display_title: "workflow_dispatch | publish-images | main | not-a-sha" },
	])
		assert.throws(
			() => validatePublicationRun({ ...run, ...change }, "42", "1"),
			/MIRROR_RUN_/u,
		);
});

test("admits preview artifacts only from the exact successful canonical main dispatch", () => {
	const preview = {
		...run,
		path: ".github/workflows/prepare-preview-images.yml",
		head_sha: sha,
		display_title: "preview-images | p1",
	};
	assert.equal(validatePreviewRun(preview, "42", "1"), sha);
	for (const change of [
		{ head_branch: "topic" },
		{ event: "push" },
		{ head_repository: { full_name: "fork/agent-infra" } },
		{ path: run.path },
		{ conclusion: "failure" },
		{ run_attempt: 2 },
		{ head_sha: "missing" },
	]) {
		assert.throws(
			() => validatePreviewRun({ ...preview, ...change }, "42", "1"),
			/MIRROR_RUN_/u,
		);
	}
});

const executorSha = "b".repeat(40);
const mainTip = "c".repeat(40);
const mainRef = {
	ref: "refs/heads/main",
	object: { type: "commit", sha: mainTip },
};
const runPath = `actions/runs/${run.id}`;
const images = [...templateNames, ...platformNames];
const jobNames = ["plan", ...images.map((image) => `build (${image})`)];
const time = (attempt, second) =>
	new Date(Date.UTC(2026, 0, 1, 0, attempt, second)).toISOString();

function job(name, attempt) {
	return {
		id: attempt * 100 + jobNames.indexOf(name) + 1,
		run_id: run.id,
		run_attempt: attempt,
		head_sha: executorSha,
		name,
		status: "completed",
		conclusion: "success",
		started_at: time(attempt, name === "plan" ? 1 : 10),
		completed_at: time(attempt, name === "plan" ? 3 : 20),
	};
}
const allJobs = (attempt) => jobNames.map((name) => job(name, attempt));

function previewFixture(...attempts) {
	const replies = new Map([
		["git/ref/heads/main", mainRef],
		[
			"actions/workflows/prepare-preview-images.yml",
			{ id: 77, path: ".github/workflows/prepare-preview-images.yml" },
		],
		[`compare/${executorSha}...${mainTip}`, { status: "ahead" }],
	]);
	for (const [index, jobs] of attempts.entries()) {
		const attempt = index + 1;
		const path = `${runPath}/attempts/${attempt}`;
		replies.set(path, {
			...run,
			path: ".github/workflows/prepare-preview-images.yml",
			display_title: "preview-images | p1",
			head_sha: executorSha,
			run_attempt: attempt,
			run_started_at: time(attempt, 0),
		});
		const pages = jobs.length > 1 ? [jobs.slice(0, 1), jobs.slice(1)] : [jobs];
		replies.set(
			`${path}/jobs?per_page=100`,
			pages.map((page) => ({ total_count: jobs.length, jobs: page })),
		);
	}
	const source = {
		slot: "p1",
		mainSha: executorSha,
		sourceSha: sha,
		branchTipSha: sha,
	};
	const artifacts = new Map([["preview-source-1", source]]);
	function imageReceipt(name, attempt) {
		const digest = digestOf(`${name}-${attempt}`);
		artifacts.set(`preview-${name}-${sha}-${attempt}`, {
			name,
			sourceSha: sha,
			source: `${ghcr}/${name}@${digest}`,
			digest,
			status: attempt === 1 ? "published" : "present",
		});
	}
	for (const image of images) imageReceipt(image, 1);
	const downloads = [];
	function api(path, paginate = false) {
		assert.equal(paginate, path.endsWith("?per_page=100"));
		if (replies.has(path)) return replies.get(path);
		assert.equal(path, `${runPath}/artifacts?per_page=100`);
		const listed = Array.from(artifacts.keys(), (name) => ({
			name,
			expired: false,
			size_in_bytes: 500,
		}));
		return [{ artifacts: listed }];
	}
	async function download(name, file) {
		downloads.push(name);
		assert.equal(
			file,
			name.startsWith("preview-source-")
				? "preview-source.json"
				: name.startsWith("preview-registry-target-")
					? "preview-registry-target.json"
					: "preview-image.json",
		);
		return JSON.stringify(artifacts.get(name));
	}
	const plan = () =>
		planFromRun(String(run.id), String(attempts.length), api, download);
	return { replies, artifacts, imageReceipt, downloads, plan, api, download };
}

test("mirror plan fits full preview receipts and producer metadata within its deadline", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "mirror-plan-budget-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const output = join(dir, "plan.json");
	const preload = join(dir, "fixture.mjs");
	const registryJob = (attempt) => job("registry_target", attempt);
	const f = previewFixture(
		[...allJobs(1), registryJob(1)],
		[job("build (web)", 2)],
	);
	f.imageReceipt("web", 2);
	f.artifacts.delete(`preview-web-${sha}-1`);
	f.artifacts.get("preview-source-1").previewSlot = "p1";
	f.artifacts.set("preview-registry-target-1", {
		slot: "p1",
		sourceSha: sha,
		run: String(run.id),
		attempt: "1",
		prefixSha256: "d".repeat(64),
	});
	const workflow = ".github/workflows/prepare-preview-images.yml";
	const pinned =
		"        run: node deploy/ack/preview-source.ts plan\n  registry_target:\n";
	f.replies.set(`contents/${workflow}?ref=${executorSha}`, {
		type: "file",
		path: workflow,
		encoding: "base64",
		size: Buffer.byteLength(pinned),
		content: Buffer.from(pinned).toString("base64"),
		sha: createHash("sha1")
			.update(`blob ${Buffer.byteLength(pinned)}\0${pinned}`)
			.digest("hex"),
	});
	const contents = [...f.artifacts].map(([name, row], i) => {
		const payload = JSON.stringify(row);
		const member = name.startsWith("preview-source-")
			? "preview-source.json"
			: name.startsWith("preview-registry-target-")
				? "preview-registry-target.json"
				: "preview-image.json";
		return {
			name,
			payload,
			member,
			id: i + 1,
			expired: false,
			digest: digestOf(payload),
			size_in_bytes: Buffer.byteLength(payload),
		};
	});
	f.replies.set(`${runPath}/artifacts?per_page=100`, [{ artifacts: contents }]);
	writeFileSync(
		preload,
		`
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const metadata = new Map(${JSON.stringify([...f.replies])});
const contents = ${JSON.stringify(contents)};
let clock = 0;
Object.defineProperty(performance, "now", { value: () => clock });
childProcess.execFileSync = (file, args, options) => {
	let result, elapsed;
	if (file === "unzip") {
		const receipt = contents.find(({payload}) => payload === fs.readFileSync(args[1], "utf8"));
		result = args[0] === "-Z1" ? receipt.member + "\\n" : receipt.payload;
		elapsed = 10_000;
	} else {
		const route = args.find(arg => arg.startsWith("repos/")).split("/").slice(3).join("/").replace(/\\?per_page=1$/, "");
		const named = contents.find(({name}) => route.includes("?name=" + name + "&"));
		const zip = contents.find(({id}) => route === "actions/artifacts/" + id + "/zip");
		result = zip ? process.env.MIRROR_FIXTURE_TAMPER === "yes" ? zip.payload.replace(/./u, " ") : zip.payload : JSON.stringify(named ? { artifacts: [named] } : metadata.get(route));
		elapsed = named || zip ? 60_000 : 30_000;
		if (!named && !zip && process.env.MIRROR_FIXTURE_OVERRUN === "yes" &&
			route.startsWith("contents/")) clock += 60_000;
	}
	const allowed = options.timeout;
	if (allowed < elapsed) {
		clock += allowed + 1;
		throw new Error("synthetic timeout");
	}
	if (allowed > elapsed) throw new Error("call may exceed its budget");
	clock += elapsed - 1;
	return options.encoding ? result : Buffer.from(result);
};
syncBuiltinESMExports();
`,
	);
	const runPlan = (
		overrun,
		readonly = false,
		tamper = "no",
		sourceMode = undefined,
	) =>
		spawnSync(
			process.execPath,
			[
				"--import",
				preload,
				...(readonly
					? ["deploy/release/image-mirror-source-check.ts", "admit"]
					: ["deploy/release/image-mirror.ts", "plan"]),
				output,
			],
			{
				env: {
					PUBLISH_RUN_ID: String(run.id),
					PUBLISH_ATTEMPT: "2",
					MIRROR_FIXTURE_OVERRUN: overrun,
					MIRROR_FIXTURE_TAMPER: tamper,
					SOURCE_CHECK_IMAGE: "web",
					MIRROR_SOURCE_MODE: sourceMode,
				},
				encoding: "utf8",
			},
		);
	const success = runPlan("no", false, "no", "configured-2");
	assert.equal(success.status, 0, success.stderr);
	const acceptedPlan = JSON.parse(readFileSync(output, "utf8"));
	assert.equal(acceptedPlan.images.length, 10);
	assert.equal(acceptedPlan.sourceMode, "configured-2");
	rmSync(output);
	const failure = runPlan("yes");
	assert.equal(failure.status, 1);
	assert.equal(failure.stderr.trim(), "MIRROR_PLAN_TIMEOUT");
	assert.throws(() => statSync(output), { code: "ENOENT" });
	const readOnly = runPlan("no", true, "no", "configured-2");
	assert.equal(readOnly.status, 0, readOnly.stderr);
	assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), {
		sourceMode: "configured-2",
		producer: { run: String(run.id), attempt: "2", sourceSha: sha, slot: "p1" },
		image: { name: "web", digest: digestOf("web-2"), objects: [] },
	});
	rmSync(output);
	for (const readonly of [true, false]) {
		for (const invalid of [
			"",
			"https://fixture.example/x",
			"ghcr,configured",
			"configured-0",
			"configured-5",
			"configured-2; echo injected",
		]) {
			const rejected = runPlan("yes", readonly, "no", invalid);
			assert.equal(rejected.status, 1);
			assert.equal(rejected.stderr.trim(), "MIRROR_SOURCE_MODE_INVALID");
			assert.throws(() => statSync(output), { code: "ENOENT" });
		}
	}
	const corrupted = runPlan("no", true, "yes", "ghcr");
	assert.equal(corrupted.status, 1);
	assert.equal(corrupted.stderr.trim(), "PREVIEW_ARTIFACT_DIGEST_INVALID");
	assert.throws(() => statSync(output), { code: "ENOENT" });
});

test("mirror requires a supported slot title and a source receipt for precisely that slot", async () => {
	const { replies, artifacts, plan } = previewFixture(allJobs(1));
	const metadata = replies.get(runPath + "/attempts/1");
	const source = artifacts.get("preview-source-1");
	for (const slot of ["p1", "p2", "p3", "p4", "p5"]) {
		metadata.display_title = "preview-images | " + slot;
		source.slot = slot;
		assert.equal((await plan()).sourceSha, sha);
	}
	for (const invalid of ["p1", ["p5"]]) {
		source.slot = invalid;
		await assert.rejects(plan, /MIRROR_PREVIEW_SOURCE_MISMATCH/);
	}
	metadata.display_title = "preview-images | p6";
	await assert.rejects(plan, /MIRROR_RUN_UNTRUSTED/);
});

test("preview copy plans inherit protected target evidence from the producer and reject new unscoped receipts", async () => {
	const producer = { ...job("registry_target", 1), id: 198 };
	const { replies, artifacts, plan } = previewFixture([
		...allJobs(1),
		producer,
	]);
	const metadata = replies.get(runPath + "/attempts/1");
	metadata.display_title = "preview-images | p2";
	const source = artifacts.get("preview-source-1");
	source.slot = "p2";
	source.previewSlot = "p2";
	const proof = {
		slot: "p2",
		sourceSha: sha,
		run: String(run.id),
		attempt: "1",
		prefixSha256: digestOf(
			"registry.example/team/agent-infra/preview/p2",
		).slice(7),
	};
	artifacts.set("preview-registry-target-1", proof);
	assert.equal((await plan()).previewRegistryPrefixSha256, proof.prefixSha256);
	for (const change of [
		{ slot: "p3" },
		{ sourceSha: "f".repeat(40) },
		{ run: "99" },
		{ attempt: "2" },
		{ prefixSha256: null },
	]) {
		artifacts.set("preview-registry-target-1", { ...proof, ...change });
		await assert.rejects(plan, /MIRROR_PREVIEW_TARGET_INVALID/);
	}
	artifacts.set("preview-registry-target-1", proof);
	delete source.previewSlot;
	await assert.rejects(plan, /MIRROR_PREVIEW_TARGET_INVALID/);
	artifacts.delete("preview-registry-target-1");
	source.previewSlot = "p2";
	await assert.rejects(plan, /MIRROR_PREVIEW_ARTIFACT_MISSING/);
});

test("Mirror recognizes four historical producer formats and does not treat missing modern proof as legacy", async () => {
	const entry = ".github/workflows/prepare-preview-images.yml";
	const sourcePath = "deploy/ack/preview-source.ts";
	const hardcoded =
		'const plan = { slot: "p1", mainSha, sourceSha, branchTipSha };';
	const sourcePlan = "const plan = { slot, mainSha, sourceSha, branchTipSha };";
	const scopedWithoutBrowser =
		"const plan = { previewSlot: admission.previewSlot, slot, mainSha, sourceSha, branchTipSha, };";
	const scopedPlan =
		"const plan = { slot, mainSha, sourceSha, branchTipSha, browserDeclarationSha256, previewSlot: admission.previewSlot };";
	const knownPlan = "        run: node deploy/ack/preview-source.ts plan";
	function file(path, content) {
		return {
			type: "file",
			path,
			encoding: "base64",
			size: Buffer.byteLength(content),
			sha: createHash("sha1")
				.update(`blob ${Buffer.byteLength(content)}\0${content}`)
				.digest("hex"),
			content: Buffer.from(content).toString("base64"),
		};
	}
	for (const [contract, planSource] of [
		["shared", hardcoded],
		["shared", sourcePlan],
		["scoped", scopedWithoutBrowser],
		["scoped", scopedPlan],
		["protected", scopedPlan],
	]) {
		const registry =
			contract === "protected"
				? [{ ...job("registry_target", 1), id: 198 }]
				: [];
		const f = previewFixture([...allJobs(1), ...registry]);
		const source = f.artifacts.get("preview-source-1");
		const path = `contents/${entry}?ref=${executorSha}`;
		f.replies.set(
			path,
			file(
				entry,
				knownPlan + (registry.length ? "\n  registry_target:\n" : "\n"),
			),
		);
		f.replies.set(
			`contents/${sourcePath}?ref=${executorSha}`,
			file(sourcePath, planSource),
		);
		const resolve = () =>
			planForMirrorPublication(String(run.id), "1", f.api, f.download);
		if (contract === "shared") {
			const sourceKey = `contents/${sourcePath}?ref=${executorSha}`;
			f.replies.set(
				sourceKey,
				file(
					sourcePath,
					"const plan = { slot, mainSha, sourceSha, branchTipSha, unknownMember };",
				),
			);
			await assert.rejects(resolve, /MIRROR_PREVIEW_PRODUCER_INVALID/);
			f.replies.set(sourceKey, file(sourcePath, planSource));
			assert.equal((await resolve()).previewSlot, undefined);
			source.previewSlot = "p1";
			await assert.rejects(resolve, /MIRROR_PREVIEW_TARGET_INVALID/);
			continue;
		}
		source.previewSlot = "p1";
		if (contract === "scoped") {
			if (planSource === scopedPlan) {
				const browser = digestOf("historical declaration").slice(7);
				source.browserDeclarationSha256 = browser;
				for (const template of ["pi", "claude", "opencode"]) {
					f.artifacts.get(
						`preview-agent-runtime-${template}-${sha}-1`,
					).browserDeclarationSha256 = browser;
				}
			}
			assert.equal((await resolve()).historicalScopedPreview, true);
			delete source.previewSlot;
			await assert.rejects(
				resolve,
				/MIRROR_PREVIEW_(SOURCE_MISMATCH|TARGET_INVALID)/,
			);
			continue;
		}
		for (const slot of ["p1", "p2"]) {
			f.replies.get(runPath + "/attempts/1").display_title =
				"preview-images | " + slot;
			source.slot = slot;
			source.previewSlot = slot;
			await assert.rejects(resolve, /MIRROR_PREVIEW_ARTIFACT_MISSING/);
			delete source.previewSlot;
			await assert.rejects(resolve, /MIRROR_PREVIEW_ARTIFACT_MISSING/);
			const proof = {
				slot,
				sourceSha: sha,
				run: String(run.id),
				attempt: "1",
				prefixSha256: digestOf(
					`registry.example/team/agent-infra/preview/${slot}`,
				).slice(7),
			};
			f.artifacts.set("preview-registry-target-1", proof);
			await assert.rejects(resolve, /MIRROR_PREVIEW_TARGET_INVALID/);
			source.previewSlot = slot;
			assert.equal(
				(await resolve()).previewRegistryPrefixSha256,
				proof.prefixSha256,
			);
			for (const binding of [
				{ slot: slot === "p1" ? "p2" : "p1" },
				{ sourceSha: "f".repeat(40) },
				{ run: "99" },
				{ attempt: "2" },
			]) {
				f.artifacts.set("preview-registry-target-1", { ...proof, ...binding });
				await assert.rejects(resolve, /MIRROR_PREVIEW_TARGET_INVALID/);
			}
			f.artifacts.delete("preview-registry-target-1");
		}
		const unreported = allJobs(1);
		f.replies.set(runPath + "/attempts/1/jobs?per_page=100", [
			{
				total_count: unreported.length,
				jobs: unreported,
			},
		]);
		await assert.rejects(resolve, /MIRROR_PREVIEW_TARGET_INVALID/);
	}
});

test("mirror requires the declaration from the plan on each eligible template", async () => {
	const { artifacts, plan } = previewFixture(allJobs(1));
	const binding = digestOf("p1 browser declaration").slice("sha256:".length);
	const source = artifacts.get("preview-source-1");
	const image = (template) =>
		artifacts.get(`preview-agent-runtime-${template}-${sha}-1`);
	source.browserDeclarationSha256 = binding;
	source.previewSlot = "p1";
	await assert.rejects(plan, /MIRROR_PREVIEW_IMAGE_MISMATCH/);
	for (const template of ["pi", "claude", "opencode"]) {
		image(template).browserDeclarationSha256 = binding;
	}
	assert.equal((await plan()).previewSlot, "p1");
	delete source.previewSlot;
	await assert.rejects(plan, /MIRROR_PREVIEW_SOURCE_MISMATCH/);
	source.previewSlot = "p1";
	image("codex").browserDeclarationSha256 = binding;
	await assert.rejects(plan, /MIRROR_PREVIEW_IMAGE_MISMATCH/);
	delete image("codex").browserDeclarationSha256;
	delete source.browserDeclarationSha256;
	await assert.rejects(plan, /MIRROR_PREVIEW_IMAGE_MISMATCH/);
});

test("uses the canonical workflow ID and endpoint attempt for qualified REST paths and jobs without run_attempt", async () => {
	const first = allJobs(1);
	const second = [{ ...first[0], id: 400 }, job("build (web)", 2)];
	for (const job of [...first, ...second]) delete job.run_attempt;
	const { replies, imageReceipt, plan, downloads } = previewFixture(
		first,
		second,
	);
	imageReceipt("web", 2);
	const metadata = replies.get(runPath + "/attempts/2");
	metadata.path += "@main";
	await plan();
	assert(downloads.includes("preview-source-1"));
	assert(downloads.includes("preview-web-" + sha + "-2"));
	metadata.workflow_id++;
	await assert.rejects(plan, /MIRROR_RUN_UNTRUSTED/u);
	metadata.workflow_id--;
	metadata.path = ".github/workflows/prepare-preview-images.yml@topic";
	await assert.rejects(plan, /MIRROR_RUN_UNTRUSTED/u);
});

test("checks the preview executor against the fully qualified main branch before consuming receipts", async () => {
	const { replies, downloads, plan } = previewFixture(allJobs(1));
	for (const ref of [
		{ ...mainRef, ref: "refs/tags/main" },
		{ ...mainRef, object: { type: "tag", sha: mainTip } },
		{ ...mainRef, object: { type: "commit", sha: "main" } },
	]) {
		replies.set("git/ref/heads/main", ref);
		await assert.rejects(plan, /MIRROR_RUN_SOURCE_NOT_ON_MAIN/u);
	}
	replies.set("git/ref/heads/main", mainRef);
	for (const status of ["behind", "diverged", undefined]) {
		replies.set(`compare/${executorSha}...${mainTip}`, { status });
		await assert.rejects(plan, /MIRROR_RUN_SOURCE_NOT_ON_MAIN/u);
	}
	assert.deepEqual(downloads, []);
});

test("keeps the release source ancestry check and production index selection on a tag run", async () => {
	const publication = {
		...run,
		run_attempt: 2,
		event: "push",
		head_branch: "v1.2.3",
		head_sha: executorSha,
		display_title: `push | publish-images | v1.2.3 | ${sha}`,
	};
	const template = `published-indexes-${sha}-2`;
	const platform = `published-platform-indexes-${sha}-2`;
	const listed = [{ name: template, expired: false, size_in_bytes: 500 }];
	const replies = new Map([
		[`${runPath}/attempts/2`, publication],
		[
			"actions/workflows/publish-images.yml",
			{ id: 77, path: ".github/workflows/publish-images.yml" },
		],
		["git/ref/heads/main", mainRef],
		[`compare/${sha}...${mainTip}`, { status: "identical" }],
		[`${runPath}/artifacts?per_page=100`, [{ artifacts: listed }]],
	]);
	const plan = () =>
		planFromRun(
			"42",
			"2",
			(path) => {
				assert(replies.has(path), `unexpected REST path ${path}`);
				return replies.get(path);
			},
			async (name, file) => {
				if (name === template && file === "published-indexes.jsonl")
					return lines(templateNames);
				assert.deepEqual(
					[name, file],
					[platform, "published-platform-indexes.jsonl"],
				);
				return lines(platformNames);
			},
		);
	assert.equal((await plan()).images.length, templateNames.length);
	listed.push({ ...listed[0], name: platform });
	assert.equal((await plan()).images.length, images.length);
	replies.set(`compare/${sha}...${mainTip}`, { status: "diverged" });
	await assert.rejects(plan, /MIRROR_RUN_SOURCE_NOT_ON_MAIN/u);
});

test("binds the source and all ten digests to their actual executions across partial reruns", async () => {
	const first = allJobs(1);
	first.find((row) => row.name === "build (platform-api)").conclusion =
		"failure";
	const second = job("build (platform-api)", 2);
	const carried = (previous) => ({
		...previous,
		id: previous.id + 300,
		run_attempt: 3,
	});
	const { plan, replies, downloads, imageReceipt } = previewFixture(
		first,
		[second],
		[carried(first[0]), carried(second), job("build (web)", 3)],
	);
	replies.get(`${runPath}/attempts/1`).conclusion = "failure";
	imageReceipt("platform-api", 2);
	imageReceipt("web", 3);
	imageReceipt("web", 4);
	const result = await plan();
	assert.equal(result.sourceSha, sha);
	assert.equal(result.status, "planned");
	const executedAt = (name) => ({ "platform-api": 2, web: 3 })[name] ?? 1;
	assert.deepEqual(
		result.images.map(({ name, digest }) => [name, digest]),
		images.map((name) => [name, digestOf(`${name}-${executedAt(name)}`)]),
	);
	assert.deepEqual(downloads, [
		"preview-source-1",
		...images.map((name) => `preview-${name}-${sha}-${executedAt(name)}`),
	]);
});

test("rejects a missing rerun receipt while the older receipt is still available", async () => {
	const partial = previewFixture(allJobs(1), [job("build (web)", 2)]);
	assert(partial.artifacts.has(`preview-web-${sha}-1`));
	await assert.rejects(partial.plan, /MIRROR_PREVIEW_ARTIFACT_MISSING/u);
	assert(!partial.downloads.includes(`preview-web-${sha}-1`));

	const { plan, artifacts, imageReceipt } = previewFixture(
		allJobs(1),
		allJobs(2),
	);
	artifacts.set("preview-source-2", artifacts.get("preview-source-1"));
	for (const name of images) imageReceipt(name, 2);
	assert.equal((await plan()).images.length, 10);
	for (const prefix of [
		"preview-source-",
		...images.map((name) => `preview-${name}-${sha}-`),
	]) {
		const latest = artifacts.get(`${prefix}2`);
		artifacts.delete(`${prefix}2`);
		assert(artifacts.has(`${prefix}1`));
		await assert.rejects(plan, /MIRROR_PREVIEW_ARTIFACT_MISSING/u);
		artifacts.set(`${prefix}2`, latest);
	}
});

test("rejects absent, unsuccessful, ambiguous and inconsistent preview job metadata", async () => {
	for (const name of ["plan", "build (web)"]) {
		const rows = allJobs(1);
		rows.find((row) => row.name === name).name = `${name} extra`;
		await assert.rejects(
			previewFixture(rows).plan,
			/MIRROR_PREVIEW_JOB_MISSING/u,
		);
	}
	const web = job("build (web)", 2);
	for (const change of [
		{ conclusion: "failure" },
		{ conclusion: "skipped" },
		{ conclusion: "cancelled" },
		{ status: "in_progress", conclusion: null },
	]) {
		await assert.rejects(
			previewFixture(allJobs(1), [{ ...web, ...change }]).plan,
			/MIRROR_PREVIEW_JOB_NOT_SUCCESSFUL/u,
		);
	}
	for (const rows of [
		[web, { ...web, id: web.id + 1 }],
		[{ ...web, run_attempt: 1 }],
		[{ ...web, run_id: 43 }],
		[{ ...web, head_sha: sha }],
		[{ ...web, id: job("plan", 1).id }],
		[{ ...web, started_at: time(1, 5) }],
		[job("plan", 2)],
		[],
	]) {
		await assert.rejects(
			previewFixture(allJobs(1), rows).plan,
			/MIRROR_PREVIEW_JOB_INVALID/u,
		);
	}
	const incomplete = previewFixture(allJobs(1), [web]);
	incomplete.replies.get(`${runPath}/attempts/2/jobs?per_page=100`)[0]
		.total_count++;
	await assert.rejects(incomplete.plan, /MIRROR_PREVIEW_JOB_INVALID/u);
});

test("rejects receipts that conflict with the recorded producer attempts", async () => {
	const { plan, artifacts, imageReceipt } = previewFixture(allJobs(1), [
		job("build (platform-api)", 2),
	]);
	imageReceipt("platform-api", 2);
	artifacts.set("preview-source-2", artifacts.get("preview-source-1"));
	await assert.rejects(plan, /MIRROR_PREVIEW_ARTIFACT_MISMATCH/u);
	artifacts.delete("preview-source-2");
	imageReceipt("web", 2);
	await assert.rejects(plan, /MIRROR_PREVIEW_ARTIFACT_MISMATCH/u);
});

test("rejects duplicate or expired artifacts for the selected producer", async () => {
	const { plan, replies, artifacts } = previewFixture(allJobs(1));
	const listed = Array.from(artifacts.keys(), (name) => ({
		name,
		expired: false,
		size_in_bytes: 500,
	}));
	const web = listed.find(
		(artifact) => artifact.name === `preview-web-${sha}-1`,
	);
	replies.set(`${runPath}/artifacts?per_page=100`, [
		{ artifacts: listed },
		{ artifacts: [web] },
	]);
	await assert.rejects(plan, /MIRROR_RELEASE_ARTIFACT_INVALID/u);
	replies.set(`${runPath}/artifacts?per_page=100`, [{ artifacts: listed }]);
	web.expired = true;
	await assert.rejects(plan, /MIRROR_RELEASE_ARTIFACT_INVALID/u);
});

test("validates the admitted source and the contents of the selected image receipt", async () => {
	const { plan, artifacts } = previewFixture(allJobs(1));
	const key = `preview-web-${sha}-1`;
	const latest = artifacts.get(key);
	for (const change of [
		{ name: "other" },
		{ sourceSha: executorSha },
		{ source: `${ghcr}/other@${latest.digest}` },
		{ status: "failed" },
	]) {
		artifacts.set(key, { ...latest, ...change });
		await assert.rejects(plan, /MIRROR_PREVIEW_IMAGE_MISMATCH/u);
	}
	artifacts.set("preview-source-1", {
		...artifacts.get("preview-source-1"),
		mainSha: sha,
	});
	await assert.rejects(plan, /MIRROR_PREVIEW_SOURCE_MISMATCH/u);
});

test("current publication includes the adapter while legacy and preview image sets keep their original shapes", () => {
	const plan = planFromPublication(
		lines([...templateNames, "agents-anywhere-adapter"]),
		lines(platformNames),
		sha,
	);
	assert.equal(
		plan.images.length,
		templateNames.length + platformNames.length + 1,
	);
	assert.ok(
		plan.images.some((image) => image.name === "agents-anywhere-adapter"),
	);
});

test("plans the amd64 child manifest of every template and Platform image", () => {
	const plan = planFromPublication(
		lines(templateNames),
		lines(platformNames),
		sha,
	);
	assert.equal(plan.status, "planned");
	assert.equal(plan.sourceSha, sha);
	assert.deepEqual(
		plan.images.map((image) => image.name).sort(),
		[...templateNames, ...platformNames].sort(),
	);
	const api = plan.images.find((image) => image.name === "platform-api");
	assert.deepEqual(api, {
		name: "platform-api",
		digest: digestOf("platform-api-amd64"),
		source: `${ghcr}/platform-api@${digestOf("platform-api-amd64")}`,
	});
	assert.equal(
		planFromPublication(lines(templateNames), undefined, sha).images.length,
		6,
	);
});

test("skips smoke publications and rejects incomplete or mismatched receipts", () => {
	assert.deepEqual(
		planFromPublication(lines(templateNames, "smoke-1-1"), undefined, sha),
		{
			schemaVersion: 1,
			status: "skipped",
			reason: "MIRROR_SMOKE_PUBLICATION",
			sourceSha: sha,
			images: [],
		},
	);
	assert.throws(
		() => planFromPublication(lines(templateNames.slice(1)), undefined, sha),
		/MIRROR_RELEASE_INCOMPLETE/u,
	);
	assert.throws(
		() =>
			planFromPublication(
				lines(templateNames, `release-${sha}`, "b".repeat(40)),
				undefined,
				sha,
			),
		/MIRROR_RELEASE_SOURCE_MISMATCH/u,
	);
	assert.throws(
		() => planFromPublication(lines(templateNames, "main"), undefined, sha),
		/MIRROR_RELEASE_TAG_INVALID/u,
	);
	assert.throws(
		() =>
			planFromPublication(
				lines(templateNames),
				lines(platformNames.slice(1)),
				sha,
			),
		/MIRROR_RELEASE_INCOMPLETE/u,
	);
	assert.throws(
		() =>
			planFromPublication(
				`${lines(templateNames)}\n${indexLine("agent-runtime-pi")}`,
				undefined,
				sha,
			),
		/MIRROR_RELEASE_INCOMPLETE/u,
	);
});

test("accepts only GHCR agent-infra references pinned by digest for a backfill", () => {
	const api = `${ghcr}/platform-api@${digestOf("api")}`;
	const postgres = `${ghcr}/postgres@${digestOf("postgres")}`;
	const plan = parseMirrorReferences(`${api}\n${postgres}, ${api}`);
	assert.equal(plan.status, "planned");
	assert.deepEqual(
		plan.images.map((image) => image.source),
		[api, postgres],
	);
	for (const text of [
		"",
		`${ghcr}/platform-api:latest`,
		`docker.io/library/postgres@${digestOf("x")}`,
		`${ghcr}/Platform@${digestOf("x")}`,
		`${ghcr}/a/b@${digestOf("x")}`,
	])
		assert.throws(
			() => parseMirrorReferences(text),
			/MIRROR_REFERENCES_INVALID/u,
		);
	assert.throws(
		() =>
			parseMirrorReferences(
				Array.from(
					{ length: 201 },
					(_, index) => `${ghcr}/image-${index}@${digestOf(String(index))}`,
				).join("\n"),
			),
		/MIRROR_REFERENCES_INVALID/u,
	);
});

test("names each target by its digest under the internal prefix", () => {
	const digest = digestOf("api");
	assert.deepEqual(
		targetReference("registry.example/team/agent-infra", {
			name: "platform-api",
			digest,
		}),
		{
			tag: `registry.example/team/agent-infra/platform-api:sha256-${digest.slice(7)}`,
			pinned: `registry.example/team/agent-infra/platform-api@${digest}`,
		},
	);
	for (const prefix of [
		"",
		"https://registry.example/x",
		"registry.example/x/",
		"Registry.example/x",
	])
		assert.throws(
			() => targetReference(prefix, { name: "platform-api", digest }),
			/MIRROR_PREFIX_INVALID/u,
		);
});

function fakeRegistry(initial = {}, overrides = {}) {
	const manifests = new Map(Object.entries(initial));
	const calls = [];
	return {
		calls,
		manifest(reference) {
			calls.push(["manifest", reference]);
			return manifests.get(reference);
		},
		platform:
			overrides.platform ??
			(() => ({
				mediaType: "application/vnd.oci.image.manifest.v1+json",
				os: "linux",
				architecture: "amd64",
			})),
		copy(source, tag, pinned) {
			calls.push(["copy", source, tag]);
			const bytes =
				overrides.copied ??
				`manifest-of-${source.split("@")[0].split("/").at(-1)}`;
			manifests.set(pinned, bytes);
		},
	};
}

test("a scoped preview build copies into its own slot even when its exact manifest already exists in production", async () => {
	const { artifacts, plan, replies } = previewFixture(allJobs(1));
	const source = artifacts.get("preview-source-1");
	const prefix = "registry.example/server/agent-infra";
	const legacy = await plan();
	assert.equal(legacy.previewSlot, undefined);
	const builds = [];
	const runMetadata = replies.get(runPath + "/attempts/1");
	const slots = ["p1", "p2", "p3", "p4", "p5"];
	for (const slot of slots) {
		runMetadata.display_title = "preview-images | " + slot;
		source.slot = slot;
		source.previewSlot = slot;
		builds.push(await plan());
	}
	const registry = fakeRegistry({}, { copied: "web-1" });
	const web = legacy.images.find((image) => image.name === "web");
	const run = (p) =>
		mirrorImages({ ...p, images: [web] }, prefix, registry, () => 0);
	assert.equal((await run(legacy)).images[0].status, "copied");
	for (const [index, build] of builds.entries()) {
		const receipt = await run(build);
		assert.equal(receipt.schemaVersion, 2);
		assert.equal(receipt.previewSlot, slots[index]);
		assert.equal(receipt.images[0].status, "copied");
		assert.equal((await run(build)).images[0].status, "present");
		assert.ok(!JSON.stringify(receipt).includes(prefix));
	}
	assert.equal((await run(legacy)).images[0].status, "present");
	assert.deepEqual(
		registry.calls
			.filter(([verb]) => verb === "copy")
			.map(([, , tag]) => tag.split(":")[0]),
		[
			prefix + "/web",
			...slots.map((slot) => prefix + "/preview/" + slot + "/web"),
		],
	);
	source.previewSlot = "p3";
	await assert.rejects(plan, /MIRROR_PREVIEW_SOURCE_MISMATCH/);
	for (const value of ["prod", "../prod", null]) {
		source.previewSlot = value;
		await assert.rejects(plan, /MIRROR_PREVIEW_SOURCE_MISMATCH/);
		await assert.rejects(
			() => run({ ...builds[0], previewSlot: value }),
			/MIRROR_PLAN_INVALID/,
		);
	}
});

test("copies missing manifests, keeps present ones, and verifies the exact bytes", async () => {
	const images = [
		{
			name: "platform-api",
			digest: digestOf("manifest-of-platform-api"),
			source: `${ghcr}/platform-api@${digestOf("manifest-of-platform-api")}`,
		},
		{
			name: "web",
			digest: digestOf("manifest-of-web"),
			source: `${ghcr}/web@${digestOf("manifest-of-web")}`,
		},
	];
	const prefix = "registry.example/team/agent-infra";
	const registry = fakeRegistry({
		[`${prefix}/web@${images[1].digest}`]: "manifest-of-web",
	});
	const receipt = await mirrorImages(
		{ schemaVersion: 1, status: "planned", sourceSha: sha, images },
		prefix,
		registry,
		() => 0,
	);
	assert.equal(receipt.status, "passed");
	assert.deepEqual(
		receipt.images.map((image) => [image.name, image.status]),
		[
			["platform-api", "copied"],
			["web", "present"],
		],
	);
	assert.equal(registry.calls.filter((call) => call[0] === "copy").length, 1);
	assert.equal(JSON.stringify(receipt).includes(prefix), false);
	assert.deepEqual(
		(
			await mirrorImages(
				{ schemaVersion: 1, status: "planned", sourceSha: sha, images },
				prefix,
				registry,
				() => 0,
			)
		).images.map((image) => image.status),
		["present", "present"],
	);
});

test("copies every planned image and preserves each digest", async () => {
	const planned = [
		...templateNames,
		...platformNames,
		"agents-anywhere-adapter",
	].map((name) => ({
		name,
		digest: digestOf(`manifest-of-${name}`),
		source: `${ghcr}/${name}@${digestOf(`manifest-of-${name}`)}`,
	}));
	const receipt = await mirrorImages(
		{ schemaVersion: 1, status: "planned", sourceSha: sha, images: planned },
		"registry.example/x",
		fakeRegistry(),
		() => 0,
	);
	assert.equal(receipt.status, "passed");
	assert.equal(receipt.images.length, planned.length);
	assert.ok(
		receipt.images.every(
			(image, index) =>
				image.status === "copied" && image.digest === planned[index].digest,
		),
	);
});

test("keeps crane commands and the complete copy within bounded time", () => {
	assert.equal(mirrorCommandTimeoutMs, 5 * 60_000);
	assert.equal(mirrorSourceReadTimeoutMs, 60_000);
	assert.equal(mirrorSourceReadAttempts, 2);
	assert.equal(mirrorBudgetMs, 75 * 60_000);
	assert.equal(
		copyFailureReason("spawnSync crane ETIMEDOUT", "registry.example"),
		"MIRROR_REGISTRY_TIMEOUT",
	);
});

test("retries a transient source platform read on the same source", async () => {
	const digest = digestOf("manifest-of-web");
	const plan = {
		schemaVersion: 1,
		status: "planned",
		sourceSha: sha,
		images: [{ name: "web", digest, source: `${ghcr}/web@${digest}` }],
	};
	let reads = 0;
	const registry = fakeRegistry(
		{},
		{
			platform() {
				reads++;
				if (reads === 1) throw new Error("spawnSync crane ETIMEDOUT");
				return {
					mediaType: "application/vnd.oci.image.manifest.v1+json",
					os: "linux",
					architecture: "amd64",
				};
			},
		},
	);
	const receipt = await mirrorImages(
		plan,
		"registry.example/x",
		registry,
		() => 0,
	);
	assert.equal(receipt.status, "passed");
	assert.equal(reads, 2);
	assert.equal(receipt.images[0].status, "copied");
});

test("classifies an exhausted source platform timeout", async () => {
	const digest = digestOf("manifest-of-web");
	const plan = {
		schemaVersion: 1,
		status: "planned",
		sourceSha: sha,
		images: [{ name: "web", digest, source: `${ghcr}/web@${digest}` }],
	};
	let reads = 0;
	const registry = fakeRegistry(
		{},
		{
			platform() {
				reads++;
				throw new Error("spawnSync crane ETIMEDOUT");
			},
		},
	);
	const receipt = await mirrorImages(
		plan,
		"registry.example/x",
		registry,
		() => 0,
	);
	assert.equal(receipt.status, "failed");
	assert.equal(reads, 2);
	assert.equal(receipt.images[0].reason, "MIRROR_SOURCE_TIMEOUT");
});

test("copies from the same source after two copy timeouts", async () => {
	const digest = digestOf("manifest-of-web");
	const source = `${ghcr}/web@${digest}`;
	const registry = fakeRegistry();
	const copy = registry.copy;
	const attempts = [];
	registry.copy = (reference, ...rest) => {
		attempts.push(reference);
		if (attempts.length < 3) throw new Error("MIRROR_SOURCE_TIMEOUT");
		copy(reference, ...rest);
	};
	const receipt = await mirrorImages(
		{
			schemaVersion: 1,
			status: "planned",
			images: [{ name: "web", digest, source }],
		},
		"registry.example/x",
		registry,
		() => 0,
	);
	assert.deepEqual(attempts, [source, source, source]);
	assert.equal(receipt.images[0].status, "copied");
});

test("classifies one timed-out copy and continues the remaining images", async () => {
	const planned = ["web", "platform-api"].map((name) => ({
		name,
		digest: digestOf(`manifest-of-${name}`),
		source: `${ghcr}/${name}@${digestOf(`manifest-of-${name}`)}`,
	}));
	const registry = fakeRegistry();
	const copy = registry.copy;
	registry.copy = (source, ...rest) => {
		if (source.includes("/web@")) throw new Error("MIRROR_SOURCE_TIMEOUT");
		copy(source, ...rest);
	};
	const receipt = await mirrorImages(
		{ schemaVersion: 1, status: "planned", sourceSha: sha, images: planned },
		"registry.example/x",
		registry,
		() => 0,
	);
	assert.equal(receipt.status, "failed");
	assert.deepEqual(
		receipt.images.map(({ name, status, reason }) => [name, status, reason]),
		[
			["web", "failed", "MIRROR_SOURCE_TIMEOUT"],
			["platform-api", "copied", undefined],
		],
	);
});

test("keeps a slow progressing first image and follows with the remaining image", async () => {
	let clock = 0;
	const registry = fakeRegistry();
	const copy = registry.copy;
	const costs = [10 * mirrorCommandTimeoutMs, mirrorCommandTimeoutMs];
	registry.copy = (...args) => {
		clock += costs.shift();
		copy(...args);
	};
	const planned = ["web", "platform-api"].map((name) => ({
		name,
		digest: digestOf(`manifest-of-${name}`),
		source: `${ghcr}/${name}@${digestOf(`manifest-of-${name}`)}`,
	}));
	const receipt = await mirrorImages(
		{ schemaVersion: 1, status: "planned", sourceSha: sha, images: planned },
		"registry.example/x",
		registry,
		() => clock,
	);
	assert.deepEqual(
		receipt.images.map(({ name, status }) => [name, status]),
		[
			["web", "copied"],
			["platform-api", "copied"],
		],
	);
});

test("stops starting images after the bounded mirror budget", async () => {
	let clock = 0;
	const registry = fakeRegistry();
	registry.copy = (...args) => {
		clock = mirrorBudgetMs;
		fakeRegistry().copy(...args);
	};
	const planned = ["web", "platform-api"].map((name) => ({
		name,
		digest: digestOf(`manifest-of-${name}`),
		source: `${ghcr}/${name}@${digestOf(`manifest-of-${name}`)}`,
	}));
	const reports = [];
	const receipt = await mirrorImages(
		{ schemaVersion: 1, status: "planned", sourceSha: sha, images: planned },
		"registry.example/x",
		registry,
		() => clock,
		undefined,
		(name, status, durationSeconds, reason) =>
			reports.push({ name, status, durationSeconds, reason }),
	);
	assert.equal(receipt.status, "failed");
	assert.deepEqual(
		receipt.images.map(({ status, reason }) => [status, reason]),
		[
			["failed", "MIRROR_TOTAL_TIMEOUT"],
			["failed", "MIRROR_NOT_STARTED"],
		],
	);
	assert.deepEqual(
		reports.map(({ name, status, reason }) => [name, status, reason]),
		[
			["web", "processing", undefined],
			["web", "failed", "MIRROR_TOTAL_TIMEOUT"],
			["platform-api", "failed", "MIRROR_NOT_STARTED"],
		],
	);
});

test("keeps two completed images before a middle total timeout and marks the rest unstarted", async () => {
	let clock = 0;
	let copies = 0;
	const registry = fakeRegistry();
	const copy = registry.copy;
	registry.copy = (...args) => {
		copies++;
		if (copies === 3) {
			clock = mirrorBudgetMs;
			throw new Error("MIRROR_TOTAL_TIMEOUT");
		}
		clock += 20_000;
		copy(...args);
	};
	const planned = Array.from({ length: 12 }, (_, index) => {
		const name = `image-${index + 1}`;
		const digest = digestOf(`manifest-of-${name}`);
		return { name, digest, source: `${ghcr}/${name}@${digest}` };
	});
	const reports = [];
	const receipt = await mirrorImages(
		{ schemaVersion: 1, status: "planned", sourceSha: sha, images: planned },
		"registry.example/x",
		registry,
		() => clock,
		undefined,
		(name, status, durationSeconds, reason) =>
			reports.push({ name, status, durationSeconds, reason }),
	);
	assert.equal(receipt.status, "failed");
	assert.deepEqual(
		receipt.images.map(({ status, reason }) => [status, reason]),
		[
			["copied", undefined],
			["copied", undefined],
			["failed", "MIRROR_TOTAL_TIMEOUT"],
			...Array.from({ length: 9 }, () => ["failed", "MIRROR_NOT_STARTED"]),
		],
	);
	assert.deepEqual(
		reports.map(({ name, status }) => [name, status]),
		[
			["image-1", "processing"],
			["image-1", "copied"],
			["image-2", "processing"],
			["image-2", "copied"],
			["image-3", "processing"],
			["image-3", "failed"],
			...Array.from({ length: 9 }, (_, index) => [
				`image-${index + 4}`,
				"failed",
			]),
		],
	);
});

test("stops retrying copy when the mirror budget is exhausted", async () => {
	const digest = digestOf("manifest-of-web");
	const source = `${ghcr}/web@${digest}`;
	const registry = fakeRegistry();
	let elapsed = 0;
	let attempts = 0;
	const platform = registry.platform;
	registry.platform = (reference) => {
		elapsed = mirrorBudgetMs - 2 * mirrorCommandTimeoutMs;
		return platform(reference);
	};
	registry.copy = () => {
		attempts++;
		elapsed += mirrorCommandTimeoutMs;
		throw new Error("MIRROR_SOURCE_TIMEOUT");
	};
	const receipt = await mirrorImages(
		{
			schemaVersion: 1,
			status: "planned",
			images: [{ name: "web", digest, source }],
		},
		"registry.example/x",
		registry,
		() => elapsed,
	);
	assert.equal(attempts, 2);
	assert.equal(receipt.images[0].reason, "MIRROR_TOTAL_TIMEOUT");
});

test("fails when the registry holds different bytes for the digest", async () => {
	const digest = digestOf("manifest-of-platform-api");
	const images = [
		{ name: "platform-api", digest, source: `${ghcr}/platform-api@${digest}` },
	];
	const receipt = await mirrorImages(
		{ schemaVersion: 1, status: "planned", sourceSha: sha, images },
		"registry.example/x",
		fakeRegistry({}, { copied: "rewritten" }),
		() => 0,
	);
	assert.equal(receipt.status, "failed");
	assert.deepEqual(
		receipt.images.map((image) => [image.status, image.reason]),
		[["failed", "MIRROR_DIGEST_MISMATCH"]],
	);
});

test("reports a failed copy without stopping the remaining images", async () => {
	const images = ["web", "platform-api"].map((name) => ({
		name,
		digest: digestOf(`manifest-of-${name}`),
		source: `${ghcr}/${name}@${digestOf(`manifest-of-${name}`)}`,
	}));
	const registry = fakeRegistry();
	const copy = registry.copy;
	let attempts = 0;
	registry.copy = (source, ...rest) => {
		if (source.includes("/web@")) {
			attempts++;
			throw new Error("registry said: secret-token");
		}
		copy(source, ...rest);
	};
	const receipt = await mirrorImages(
		{ schemaVersion: 1, status: "planned", sourceSha: sha, images },
		"registry.example/x",
		registry,
		() => 0,
	);
	assert.equal(attempts, 3);
	assert.equal(receipt.status, "failed");
	assert.deepEqual(
		receipt.images.map((image) => [image.name, image.status, image.reason]),
		[
			["web", "failed", "MIRROR_COPY_FAILED"],
			["platform-api", "copied", undefined],
		],
	);
	assert.equal(JSON.stringify(receipt).includes("secret-token"), false);
});

test("renders a summary without the internal prefix", () => {
	const digest = digestOf("api");
	const text = summaryMarkdown({
		schemaVersion: 1,
		status: "passed",
		sourceSha: sha,
		durationSeconds: 12.5,
		images: [
			{ name: "platform-api", digest, status: "copied", durationSeconds: 12.5 },
		],
	});
	assert.match(text, /platform-api/u);
	assert.match(text, /12\.5/u);
	assert.match(text, new RegExp(digest, "u"));
	assert.match(
		summaryMarkdown({
			schemaVersion: 1,
			status: "skipped",
			reason: "MIRROR_SMOKE_PUBLICATION",
			sourceSha: sha,
			images: [],
		}),
		/MIRROR_SMOKE_PUBLICATION/u,
	);
});

test("an existing non-amd64 target cannot satisfy a mirror request", async () => {
	const bytes = "manifest-of-web";
	const digest = digestOf(bytes);
	const prefix = "registry.example/x";
	const plan = parseMirrorReferences(`${ghcr}/web@${digest}`);
	const registry = fakeRegistry(
		{ [`${prefix}/web@${digest}`]: bytes },
		{
			platform: () => ({
				mediaType: "application/vnd.oci.image.manifest.v1+json",
				os: "linux",
				architecture: "arm64",
			}),
		},
	);
	const result = await mirrorImages(plan, prefix, registry);
	assert.equal(result.images[0].reason, "MIRROR_PLATFORM_INVALID");
	assert.equal(
		registry.calls.some((entry) => entry[0] === "copy"),
		false,
	);
});

test("rejects arm64 manifests and multi-architecture indexes before copying", async () => {
	const digest = digestOf("manifest-of-platform-api");
	const plan = {
		schemaVersion: 1,
		status: "planned",
		sourceSha: sha,
		images: [
			{
				name: "platform-api",
				digest,
				source: `${ghcr}/platform-api@${digest}`,
			},
		],
	};
	for (const platform of [
		{
			mediaType: "application/vnd.oci.image.manifest.v1+json",
			os: "linux",
			architecture: "arm64",
		},
		{ mediaType: "application/vnd.oci.image.index.v1+json" },
		{ mediaType: "application/vnd.docker.distribution.manifest.list.v2+json" },
	]) {
		const registry = fakeRegistry({}, { platform: () => platform });
		const receipt = await mirrorImages(
			plan,
			"registry.example/x",
			registry,
			() => 0,
		);
		assert.deepEqual(
			receipt.images.map((image) => image.reason),
			["MIRROR_PLATFORM_INVALID"],
		);
		assert.equal(
			registry.calls.some((call) => call[0] === "copy"),
			false,
		);
	}
	const unreadable = fakeRegistry(
		{},
		{
			platform: () => {
				throw new Error("denied");
			},
		},
	);
	assert.deepEqual(
		(
			await mirrorImages(plan, "registry.example/x", unreadable, () => 0)
		).images.map((image) => image.reason),
		["MIRROR_SOURCE_DENIED"],
	);
});

test("mirrors a tag release only when its source is on main", () => {
	assert.doesNotThrow(() => assertSourceOnMain({ status: "ahead" }));
	assert.doesNotThrow(() => assertSourceOnMain({ status: "identical" }));
	for (const status of ["behind", "diverged", undefined])
		assert.throws(
			() => assertSourceOnMain({ status }),
			/MIRROR_RUN_SOURCE_NOT_ON_MAIN/u,
		);
});

test("classifies copy failures without exposing the host or message", () => {
	const host = "registry.example";
	for (const [output, reason] of [
		[
			`Error: PUT https://${host}/v2/x/blobs/uploads/: UNAUTHORIZED: unauthorized to access repository`,
			"MIRROR_TARGET_UNAUTHORIZED",
		],
		[
			`Error: HEAD https://${host}/v2/x/manifests/y: unexpected status code 403 Forbidden`,
			"MIRROR_TARGET_DENIED",
		],
		[
			`Error: PUT https://${host}/v2/x/blobs/uploads/y: DIGEST_INVALID: provided digest did not match uploaded content`,
			"MIRROR_DIGEST_MISMATCH",
		],
		[
			`Error: Get "https://${host}/v2/": dial tcp 1.2.3.4:443: i/o timeout`,
			"MIRROR_TARGET_TIMEOUT",
		],
		[
			`Error: Get "https://${host}/v2/": dial tcp: lookup ${host}: no such host`,
			"MIRROR_TARGET_DNS_FAILED",
		],
		[
			`Error: Get "https://${host}/v2/": read: connection reset by peer`,
			"MIRROR_TARGET_CONNECTION_FAILED",
		],
		[
			`Error: PUT https://${host}/v2/x/blobs/uploads/abc: unexpected status code 413 Request Entity Too Large`,
			"MIRROR_TARGET_TOO_LARGE",
		],
		[
			"Error: GET https://ghcr.io/v2/x/blobs/sha256:abc: unexpected status code 502 Bad Gateway",
			"MIRROR_SOURCE_SERVER_ERROR",
		],
		[
			"Error: tls: failed to verify certificate: x509: certificate signed by unknown authority",
			"MIRROR_REGISTRY_TLS_FAILED",
		],
		["Error: something unexpected", "MIRROR_COPY_FAILED"],
	]) {
		const result = copyFailureReason(output, host);
		assert.equal(result, reason, output);
		assert.equal(result.includes("registry"), false);
	}
});

test("keeps a classified copy failure reason in the receipt", async () => {
	const digest = digestOf("manifest-of-web");
	const registry = fakeRegistry();
	registry.copy = () => {
		throw new Error("MIRROR_TARGET_TIMEOUT");
	};
	const receipt = await mirrorImages(
		{
			schemaVersion: 1,
			status: "planned",
			sourceSha: sha,
			images: [{ name: "web", digest, source: `${ghcr}/web@${digest}` }],
		},
		"registry.example/x",
		registry,
		() => 0,
	);
	assert.deepEqual(
		receipt.images.map((image) => image.reason),
		["MIRROR_TARGET_TIMEOUT"],
	);
});

test("reads from GHCR unless in-China source mirrors are configured", () => {
	assert.deepEqual(parseSourcePrefixes(undefined), [ghcr]);
	assert.deepEqual(parseSourcePrefixes(""), [ghcr]);
	assert.deepEqual(
		parseSourcePrefixes(
			"mirror-a.example/agoraio-extensions/agent-infra, mirror-b.example/agoraio-extensions/agent-infra",
		),
		[
			"mirror-a.example/agoraio-extensions/agent-infra",
			"mirror-b.example/agoraio-extensions/agent-infra",
		],
	);
	for (const text of [
		"https://mirror.example/x",
		"mirror.example",
		"a.example/x,b.example/x,c.example/x,d.example/x,e.example/x",
	])
		assert.throws(() => parseSourcePrefixes(text), /MIRROR_SOURCE_INVALID/u);
});

test("GHCR source mode uses only the authority and rejects other dispatch values", () => {
	const configured = "first.example/agent-infra, second.example/agent-infra";
	assert.deepEqual(parseSourcePrefixes(configured, "configured"), [
		"first.example/agent-infra",
		"second.example/agent-infra",
	]);
	assert.deepEqual(parseSourcePrefixes(configured, "ghcr"), [ghcr]);
	for (const value of [
		"",
		"GHCR",
		"ghcr ",
		"https://example.test/x",
		"ghcr,configured",
		null,
		["ghcr"],
	])
		assert.throws(
			() => parseSourcePrefixes(configured, value),
			/MIRROR_SOURCE_MODE_INVALID/u,
		);
});

test("falls back to the next source mirror and keeps mirrors out of the receipt", async () => {
	const digest = digestOf("manifest-of-web");
	const plan = {
		schemaVersion: 1,
		status: "planned",
		sourceSha: sha,
		images: [{ name: "web", digest, source: `${ghcr}/web@${digest}` }],
	};
	const sources = [
		"mirror-a.example/agoraio-extensions/agent-infra",
		"mirror-b.example/agoraio-extensions/agent-infra",
	];
	const unreadable = fakeRegistry(
		{},
		{
			platform: (reference) => {
				if (reference.startsWith("mirror-a.")) throw new Error("unreachable");
				return {
					mediaType: "application/vnd.oci.image.manifest.v1+json",
					os: "linux",
					architecture: "amd64",
				};
			},
		},
	);
	const first = await mirrorImages(
		plan,
		"registry.example/x",
		unreadable,
		() => 0,
		sources,
	);
	assert.deepEqual(
		first.images.map((image) => image.status),
		["copied"],
	);
	assert.deepEqual(
		unreadable.calls
			.filter((call) => call[0] === "copy")
			.map((call) => call[1]),
		[`${sources[1]}/web@${digest}`],
	);
	assert.equal(JSON.stringify(first).includes("mirror-"), false);

	const failing = fakeRegistry();
	const copy = failing.copy;
	failing.copy = (source, ...rest) => {
		if (source.startsWith("mirror-a."))
			throw new Error("MIRROR_SOURCE_TIMEOUT");
		copy(source, ...rest);
	};
	assert.deepEqual(
		(
			await mirrorImages(plan, "registry.example/x", failing, () => 0, sources)
		).images.map((image) => image.status),
		["copied"],
	);

	const allFail = fakeRegistry();
	allFail.copy = () => {
		throw new Error("MIRROR_SOURCE_TIMEOUT");
	};
	assert.deepEqual(
		(
			await mirrorImages(plan, "registry.example/x", allFail, () => 0, sources)
		).images.map((image) => image.reason),
		["MIRROR_SOURCE_TIMEOUT"],
	);
});

test("falls back immediately after a deterministic copy failure", async () => {
	const digest = digestOf("manifest-of-web");
	const source = `${ghcr}/web@${digest}`;
	const fallback = "mirror.example/agent-infra";
	for (const reason of ["MIRROR_SOURCE_DENIED", "MIRROR_DIGEST_MISMATCH"]) {
		const registry = fakeRegistry();
		const copy = registry.copy;
		const attempts = [];
		registry.copy = (reference, ...rest) => {
			attempts.push(reference);
			if (reference === source) throw new Error(reason);
			copy(reference, ...rest);
		};
		const receipt = await mirrorImages(
			{
				schemaVersion: 1,
				status: "planned",
				images: [{ name: "web", digest, source }],
			},
			"registry.example/x",
			registry,
			() => 0,
			[ghcr, fallback],
		);
		assert.deepEqual(attempts, [source, `${fallback}/web@${digest}`]);
		assert.equal(receipt.images[0].status, "copied");
	}
});

test("copy requires the slot's authorized physical prefix before invoking crane", (t) => {
	const directory = mkdtempSync(join(tmpdir(), "preview-mirror-target-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const prefix = "registry.example/project/agent";
	const plan = join(directory, "plan.json");
	const receipt = join(directory, "receipt.json");
	const crane = join(directory, "crane");
	const marker = join(directory, "called");
	const digest = digestOf("test");
	writeFileSync(
		plan,
		JSON.stringify({
			schemaVersion: 1,
			status: "planned",
			previewSlot: "p2",
			images: [{ name: "web", digest, source: `${ghcr}/web@${digest}` }],
		}),
	);
	writeFileSync(crane, '#!/bin/sh\n: > "$CRANE_MARKER"\nexit 1\n', {
		mode: 0o700,
	});
	const binding = {
		slot: "p2",
		prefixSha256: digestOf(prefix + "/preview/p2").slice(7),
		run: "88",
		attempt: "2",
	};
	for (const value of [
		undefined,
		{ ...binding, slot: "p3" },
		{ ...binding, prefixSha256: digestOf(prefix + "/preview/p3").slice(7) },
		{ ...binding, prefixSha256: digestOf(prefix).slice(7) },
		{ ...binding, attempt: "1" },
	]) {
		const result = spawnSync(
			process.execPath,
			[
				fileURLToPath(
					new URL("../deploy/release/image-mirror.ts", import.meta.url),
				),
				"copy",
				plan,
				receipt,
			],
			{
				env: {
					PATH: process.env.PATH,
					CRANE_BIN: crane,
					CRANE_MARKER: marker,
					MIRROR_REPOSITORY_PREFIX: prefix,
					GITHUB_RUN_ID: "88",
					GITHUB_RUN_ATTEMPT: "2",
					...(value ? { PREVIEW_REGISTRY_BINDING: JSON.stringify(value) } : {}),
				},
				encoding: "utf8",
			},
		);
		assert.equal(result.status, 1, result.stderr);
		assert.equal(result.stderr.trim(), "MIRROR_PREVIEW_TARGET_INVALID");
		assert.throws(() => readFileSync(marker), /ENOENT/);
		assert.throws(() => readFileSync(receipt), /ENOENT/);
	}
});

test("copy CLI finishes a socket stream that exceeds the old command deadline", {
	skip: process.platform !== "linux",
}, async (t) => {
	const { result, receipt, destinationReads, durationMs } =
		await runStreamingCopyCli(t);
	assert.equal(result.status, 0, JSON.stringify(receipt));
	assert.equal(receipt.images[0].status, "copied");
	assert.equal(destinationReads, 2);
	assert(durationMs >= 1_500);
	const rows = result.stdout.trim().split("\n").map(JSON.parse);
	const progress = rows.filter(({ event }) => event === "mirror_copy_progress");
	assert(progress.length >= 2);
	assert(progress.some(({ processRead }) => processRead === "advanced"));
	let previousElapsed = 0;
	for (const row of progress) {
		assert.deepEqual(row, {
			event: "mirror_copy_progress",
			name: "web",
			stage: "copy",
			source: 1,
			attempt: 1,
			elapsedMs: row.elapsedMs,
			processRead: row.processRead,
		});
		assert(
			Number.isSafeInteger(row.elapsedMs) &&
				row.elapsedMs - previousElapsed >= 300,
		);
		assert(["advanced", "unchanged"].includes(row.processRead));
		previousElapsed = row.elapsedMs;
	}
	const copyStart = rows.findIndex(({ stage }) => stage === "copy");
	assert.deepEqual(
		rows.slice(copyStart + 1, copyStart + 1 + progress.length),
		progress,
	);
	const copyFinished = copyStart + 1 + progress.length;
	assert.deepEqual(rows.slice(copyFinished, copyFinished + 2), [
		{
			event: "mirror_copy_diagnostic",
			name: "web",
			source: 1,
			attempt: 1,
			side: "unknown",
			phase: "unknown",
			status: "unknown",
			object: "unknown",
		},
		{
			event: "mirror_operation",
			name: "web",
			stage: "target_readback",
			source: 1,
			attempt: 1,
		},
	]);
});

test("copy CLI verifies a successful copy when proc I/O disappears before completion is reported", {
	skip: process.platform !== "linux",
}, async (t) => {
	const { result, receipt, sources, destinationReads } =
		await runStreamingCopyCli(t, { delayClose: true });
	assert.equal(result.status, 0, JSON.stringify(receipt));
	assert.equal(receipt.images[0].status, "copied");
	assert.deepEqual(sources, ["first.example"]);
	assert.equal(destinationReads, 2);
});

test("copy CLI preserves a natural denial when proc I/O disappears before completion is reported", {
	skip: process.platform !== "linux",
}, async (t) => {
	const { result, receipt, sources, destinationReads } =
		await runStreamingCopyCli(t, { mode: "denied", delayClose: true });
	assert.equal(result.status, 1);
	assert.equal(receipt.images[0].reason, "MIRROR_SOURCE_DENIED");
	assert.deepEqual(sources, ["first.example"]);
	assert.equal(destinationReads, 1);
});

test("copy CLI reaps a stalled copy even when it logs and tries the next source", {
	skip: process.platform !== "linux",
}, async (t) => {
	const { result, receipt, sources } = await runStreamingCopyCli(t, {
		mode: "stall",
		budgetMs: 7_000,
	});
	assert.equal(result.status, 0, JSON.stringify(receipt));
	assert.equal(receipt.images[0].status, "copied");
	assert.deepEqual(sources, [
		"first.example",
		"first.example",
		"first.example",
		"second.example",
	]);
	assert(!result.stderr.includes("fixture-private-log"));
	const rows = result.stdout.trim().split("\n").map(JSON.parse);
	assert(rows.some(({ processRead }) => processRead === "unchanged"));
	assert.deepEqual(
		rows
			.filter(
				({ event, stage }) => event === "mirror_operation" && stage === "copy",
			)
			.map(({ source, attempt }) => [source, attempt]),
		[
			[1, 1],
			[1, 2],
			[1, 3],
			[2, 1],
		],
	);
});

test("copy CLI kills an active stream at the total budget with no retry or target readback", {
	skip: process.platform !== "linux",
}, async (t) => {
	const { result, receipt, sources, destinationReads, completedStreams } =
		await runStreamingCopyCli(t, { budgetMs: 1_350, extraImage: true });
	assert.equal(result.status, 1);
	assert.equal(receipt.images[0].reason, "MIRROR_TOTAL_TIMEOUT");
	assert.deepEqual(sources, ["first.example"]);
	assert.equal(destinationReads, 1);
	assert.equal(completedStreams, 0);
	const rows = result.stdout.trim().split("\n").map(JSON.parse);
	assert.deepEqual(
		rows
			.filter(({ event }) => event === "mirror_operation")
			.map(({ name, stage }) => [name, stage]),
		[
			["web", "target_manifest"],
			["web", "source_platform"],
			["web", "copy"],
		],
	);
	assert.deepEqual(
		rows
			.filter(({ name }) => name === "platform-api")
			.map(({ status, reason }) => [status, reason]),
		[["failed", "MIRROR_NOT_STARTED"]],
	);
});

test("copy CLI keeps the original deadline if process I/O progress cannot be read", {
	skip: process.platform !== "linux",
}, async (t) => {
	const { result, receipt, sources, destinationReads } =
		await runStreamingCopyCli(t, { progressUnreadable: true });
	assert.equal(result.status, 1);
	assert.equal(receipt.images[0].reason, "MIRROR_REGISTRY_TIMEOUT");
	assert.deepEqual(sources, [
		"first.example",
		"first.example",
		"first.example",
		"second.example",
		"second.example",
		"second.example",
	]);
	assert.equal(destinationReads, 1);
	const rows = result.stdout.trim().split("\n").map(JSON.parse);
	const progress = rows.filter(({ event }) => event === "mirror_copy_progress");
	assert.deepEqual(
		[...new Set(progress.map(({ processRead }) => processRead))],
		["unavailable"],
	);
});

for (const mode of ["stdout", "stderr"]) {
	test(`copy CLI bounds and discards excess ${mode} before falling back`, async (t) => {
		const { result, receipt, sources } = await runStreamingCopyCli(t, { mode });
		assert.equal(result.status, 0, JSON.stringify(receipt));
		assert.deepEqual(sources, [
			"first.example",
			"first.example",
			"first.example",
			"second.example",
		]);
		assert(
			!JSON.stringify({ result, receipt }).includes("fixture-private-log"),
		);
	});
}

async function runStreamingCopyCli(
	t,
	{
		budgetMs = 10_000,
		mode = "slow",
		progressUnreadable = false,
		delayClose = false,
		extraImage = false,
	} = {},
) {
	const directory = mkdtempSync(join(tmpdir(), "image-mirror-stream-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const plan = join(directory, "plan.json");
	const receipt = join(directory, "receipt.json");
	const crane = join(directory, "crane");
	const preload = join(directory, "short-clock.mjs");
	const destinationReads = join(directory, "manifest-reads");
	const copyPids = join(directory, "copy-pids");
	const configs = join(directory, "configs");
	const manifest = '{"mediaType":"application/vnd.oci.image.manifest.v1+json"}';
	const digest = digestOf(manifest);
	writeFileSync(
		plan,
		JSON.stringify({
			schemaVersion: 1,
			status: "planned",
			images: [
				{ name: "web", digest, source: `${ghcr}/web@${digest}` },
				...(extraImage
					? [
							{
								name: "platform-api",
								digest,
								source: `${ghcr}/platform-api@${digest}`,
							},
						]
					: []),
			],
		}),
	);
	writeFileSync(
		preload,
		shortMirrorClock(budgetMs, progressUnreadable, delayClose),
	);
	writeFileSync(
		crane,
		`#!${process.execPath}
const { appendFileSync, existsSync, writeFileSync } = require("node:fs");
const { connect } = require("node:net");
const [action, source] = process.argv.slice(2);
const marker = process.env.DOCKER_CONFIG + "/copied";
if (action === "manifest") {
	if (source.startsWith("registry.example/")) {
		appendFileSync(process.env.DESTINATION_READS, "read\\n");
		if (!existsSync(marker)) process.exit(1);
	}
	process.stdout.write(${JSON.stringify(manifest)});
}
if (action === "config") process.stdout.write('{"os":"linux","architecture":"amd64"}');
if (action === "auth") appendFileSync(process.env.CONFIGS, process.env.DOCKER_CONFIG + "\\n");
if (action === "copy") {
	const host = source.split("/")[0];
	appendFileSync(process.env.COPY_PIDS, process.pid + " " + host + "\\n");
	const mode = process.env.COPY_MODE;
	if (mode === "slow" || mode === "denied" || (mode === "stall" && host === "first.example")) {
		const socket = connect(Number(process.env.PORT), "127.0.0.1");
		socket.write(mode);
		socket.resume();
		socket.once("end", () => {
			if (mode === "denied") {
				process.stderr.write(host + ": 403 DENIED\\n");
				process.exitCode = 1;
			} else writeFileSync(marker, "");
		});
		if (mode === "stall") setInterval(() => process.stderr.write("fixture-private-log\\n"), 100);
	} else if (host === "first.example") {
		process[mode].write(Buffer.alloc(17 * 1024 * 1024, "fixture-private-log"), error => {
			if (!error) writeFileSync(marker, "");
		});
	} else writeFileSync(marker, "");
}
`,
		{ mode: 0o700 },
	);
	let completedStreams = 0;
	const server = createServer((socket) => {
		socket.once("data", (mode) => {
			if (mode.toString() === "stall") {
				socket.write(Buffer.alloc(4_096));
				return;
			}
			let chunks = 0;
			const send = setInterval(() => {
				socket.write(Buffer.alloc(4_096));
				if (++chunks === 16) {
					completedStreams++;
					socket.end();
				}
			}, 100);
			socket.once("close", () => clearInterval(send));
		});
		socket.on("error", () => socket.destroy());
	});
	t.after(() => server.close());
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const started = performance.now();
	const capture = promisify(execFile);
	const result = await capture(
		process.execPath,
		[
			"--import",
			preload,
			fileURLToPath(
				new URL("../deploy/release/image-mirror.ts", import.meta.url),
			),
			"copy",
			plan,
			receipt,
		],
		{
			timeout: 12_000,
			env: {
				CRANE_BIN: crane,
				MIRROR_REPOSITORY_PREFIX: "registry.example/team/agent-infra",
				MIRROR_SOURCE_PREFIXES: delayClose
					? "first.example/agent-infra"
					: "first.example/agent-infra second.example/agent-infra",
				PORT: String(server.address().port),
				DESTINATION_READS: destinationReads,
				COPY_PIDS: copyPids,
				CONFIGS: configs,
				COPY_MODE: mode,
			},
		},
	).then(
		(output) => ({ ...output, status: 0 }),
		(error) => ({ ...error, status: error.code }),
	);
	const copies = readFileSync(copyPids, "utf8")
		.trim()
		.split("\n")
		.map((line) => line.split(" "));
	for (const [pid] of copies)
		assert.throws(() => process.kill(Number(pid), 0), { code: "ESRCH" });
	for (const config of readFileSync(configs, "utf8").trim().split("\n")) {
		assert.throws(() => statSync(config), { code: "ENOENT" });
	}
	return {
		result,
		receipt: JSON.parse(readFileSync(receipt, "utf8")),
		durationMs: performance.now() - started,
		destinationReads: readFileSync(destinationReads, "utf8").trim().split("\n")
			.length,
		sources: copies.map(([, host]) => host),
		completedStreams,
	};
}

function shortMirrorClock(budgetMs, progressUnreadable, delayClose = false) {
	return `
import childProcess from "node:child_process";
import fs from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
if (${progressUnreadable}) {
	const read = fs.readFileSync;
	fs.readFileSync = (path, ...args) => {
		if (typeof path === "string" && path.startsWith("/proc/") && path.endsWith("/io"))
			throw Object.assign(new Error("fixture denies access to proc I/O"), { code: "EACCES" });
		return read(path, ...args);
	};
}
if (${delayClose}) {
	const execFile = childProcess.execFile;
	childProcess.execFile = (file, args, options, callback) =>
		execFile(file, args, options, (error, stdout, stderr) => {
			// Let the watchdog observe the missing proc entry before delivering a natural exit.
			if (args[0] === "copy" && (!error || typeof error.code === "number"))
				setTimeout(callback, 200, error, stdout, stderr);
			else callback(error, stdout, stderr);
		});
}
syncBuiltinESMExports();
registerHooks({ load(url, context, nextLoad) {
	const loaded = nextLoad(url, context);
	if (!url.endsWith("/deploy/release/image-mirror.ts")) return loaded;
	const source = loaded.source.toString()
		.replace("mirrorCommandTimeoutMs = 5 * 60_000", "mirrorCommandTimeoutMs = 1_000")
		.replace("mirrorBudgetMs = 75 * 60_000", "mirrorBudgetMs = ${budgetMs}")
		.replace("mirrorProgressPollMs = 1_000", "mirrorProgressPollMs = 50")
		.replace("mirrorProgressReportMs = 60_000", "mirrorProgressReportMs = 300");
	return { ...loaded, source };
} });
`;
}

function runCopyCli(
	t,
	{
		sources,
		stderr,
		timeout = false,
		targetSlot,
		historical = false,
		sourceReadError = false,
		badReadback = false,
		sourceMode,
		expectReceipt = true,
	},
) {
	const directory = mkdtempSync(join(tmpdir(), "image-mirror-copy-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const plan = join(directory, "plan.json");
	const receipt = join(directory, "receipt.json");
	const crane = join(directory, "crane");
	const calls = join(directory, "calls.log");
	const invoked = join(directory, "crane-invoked");
	const summary = join(directory, "summary.md");
	const manifest = '{"mediaType":"application/vnd.oci.image.manifest.v1+json"}';
	const digest = digestOf(manifest);
	writeFileSync(
		plan,
		JSON.stringify({
			schemaVersion: 1,
			status: "planned",
			sourceMode,
			...(historical
				? { previewSlot: "p1", historicalScopedPreview: true, sourceSha: sha }
				: {}),
			...(targetSlot
				? {
						previewSlot: targetSlot,
						previewRegistryPrefixSha256: digestOf(
							"registry.example/team/agent-infra/preview/" + targetSlot,
						).slice(7),
					}
				: {}),
			images: [{ name: "web", digest, source: `${ghcr}/web@${digest}` }],
		}),
	);
	writeFileSync(
		crane,
		`#!/bin/sh
: > "$CRANE_INVOKED"
case "$1" in
	auth) /bin/cat >/dev/null ;;
	manifest)
		case "$2" in
			registry.example/*)
				test -f "$DOCKER_CONFIG/copied" || exit 1
				if [ "$BAD_READBACK" = yes ]; then printf '%s' 'fixture-altered-manifest'; exit 0; fi
				;;
			first.example/*)
				if [ "$SOURCE_READ_ERROR" = yes ]; then
					printf '%s' 'https://first.example/private-source: fixture-source-read-error' >&2
					exit 1
				fi
				;;
		esac
		printf '%s' '${manifest}'
		;;
	config) printf '%s' '{"os":"linux","architecture":"amd64"}' ;;
	copy)
		printf '%s\\n' "$2" >> "$COPY_CALLS"
		case "$2" in
			first.example/*)
				printf '%s' "$COPY_STDERR" >&2
				if [ "$COPY_TIMES_OUT" = yes ]; then exec /bin/sleep 10; fi
				exit 1 ;;
		esac
		printf '%s' 'fixture-private-copy-output'
		: > "$DOCKER_CONFIG/copied"
		;;
esac
`,
		{ mode: 0o700 },
	);
	const preload = join(directory, "copy-timeout.mjs");
	if (timeout) writeFileSync(preload, shortMirrorClock(10_000, false));
	const result = spawnSync(
		process.execPath,
		[
			...(timeout ? ["--import", preload] : []),
			fileURLToPath(
				new URL("../deploy/release/image-mirror.ts", import.meta.url),
			),
			"copy",
			plan,
			receipt,
		],
		{
			env: {
				CRANE_BIN: crane,
				COPY_CALLS: calls,
				CRANE_INVOKED: invoked,
				COPY_STDERR: stderr,
				COPY_TIMES_OUT: timeout ? "yes" : "no",
				SOURCE_READ_ERROR: sourceReadError ? "yes" : "no",
				BAD_READBACK: badReadback ? "yes" : "no",
				MIRROR_REGISTRY_USERNAME: "fixture-private-username",
				MIRROR_REGISTRY_PASSWORD: "fixture-private-password",
				GITHUB_STEP_SUMMARY: summary,
				MIRROR_REPOSITORY_PREFIX: "registry.example/team/agent-infra",
				MIRROR_SOURCE_PREFIXES: sources.join(" "),
			},
			encoding: "utf8",
		},
	);
	if (!expectReceipt) {
		assert.equal(result.status, 1);
		assert.throws(() => statSync(receipt), { code: "ENOENT" });
		assert.throws(() => statSync(invoked), { code: "ENOENT" });
		return { result };
	}
	assert.ok(statSync(receipt, { throwIfNoEntry: false }), result.stderr);
	const saved = JSON.parse(readFileSync(receipt, "utf8"));
	return {
		result,
		saved,
		calls: readFileSync(calls, "utf8").trim().split("\n"),
		image: saved.images[0],
		digest,
		summary: readFileSync(summary, "utf8"),
	};
}

test("the copy CLI rejects invalid or missing source positions before invoking crane", (t) => {
	const prefix = "first.example/agent-infra";
	for (const [sourceMode, sources, error] of [
		["configured-2", [], "MIRROR_SOURCE_INVALID"],
		["configured-2", [prefix, prefix], "MIRROR_SOURCE_INVALID"],
		[
			"configured-1",
			[prefix, "https://invalid.example/path"],
			"MIRROR_SOURCE_INVALID",
		],
		["configured-5", [prefix], "MIRROR_SOURCE_MODE_INVALID"],
		["configured-2; echo injected", [prefix], "MIRROR_SOURCE_MODE_INVALID"],
		["https://invalid.example/path", [prefix], "MIRROR_SOURCE_MODE_INVALID"],
	]) {
		const { result } = runCopyCli(t, {
			sourceMode,
			sources,
			expectReceipt: false,
		});
		assert.equal(result.stderr.trim(), error);
	}
});

test("the copy CLI honors the admitted GHCR mode and records only the enum", (t) => {
	const { result, saved, summary, calls, digest } = runCopyCli(t, {
		sources: ["first.example/agent-infra", "second.example/agent-infra"],
		targetSlot: "p2",
		sourceMode: "ghcr",
	});
	assert.equal(result.status, 0, result.stderr);
	assert.equal(saved.previewSlot, "p2");
	assert.equal(saved.sourceMode, "ghcr");
	assert.deepEqual(calls, [ghcr + "/web@" + digest]);
	assert.match(summary, /Source mode: .*ghcr/u);
	assert.equal(
		JSON.parse(result.stdout.trim().split("\n").at(-1)).sourceMode,
		"ghcr",
	);
	assert.doesNotMatch(
		JSON.stringify(saved) + summary + result.stdout,
		/(?:first|second|registry)\.example|fixture-private/u,
	);
});

test("copy CLI streams logical image names and statuses without registry errors", (t) => {
	const { result, saved, summary } = runCopyCli(t, {
		sources: ["first.example/agent-infra"],
		stderr: "registry.example: 403 DENIED opaque-auth-material",
	});
	assert.equal(result.status, 1);
	assert.equal(saved.status, "failed");
	const rows = result.stdout.trim().split("\n").map(JSON.parse);
	assert.deepEqual(
		rows
			.filter(({ event, status, name }) => !event && status && name)
			.map(({ name, status }) => [name, status]),
		[
			["web", "processing"],
			["web", "failed"],
		],
	);
	assert.deepEqual(
		rows.filter(({ event }) => event === "mirror_operation"),
		[
			{ event: "mirror_operation", name: "web", stage: "target_manifest" },
			{
				event: "mirror_operation",
				name: "web",
				stage: "source_platform",
				source: 1,
				attempt: 1,
			},
			{
				event: "mirror_operation",
				name: "web",
				stage: "copy",
				source: 1,
				attempt: 1,
			},
		],
	);
	assert(
		rows
			.filter(({ event, status, name }) => !event && status && name)
			.every(
				({ durationSeconds }) =>
					Number.isFinite(durationSeconds) && durationSeconds >= 0,
			),
	);
	assert.doesNotMatch(
		result.stdout + result.stderr + JSON.stringify(saved) + summary,
		/opaque-auth-material|registry\.example|first\.example|fixture-private-/u,
	);
});

test("copy CLI numbers source platform retries and preserves the successful fallback", (t) => {
	const { result, saved, summary } = runCopyCli(t, {
		sources: ["first.example/private-source", "second.example/private-source"],
		sourceReadError: true,
	});
	assert.equal(result.status, 0);
	assert.equal(saved.images[0].status, "copied");
	const rows = result.stdout.trim().split("\n").map(JSON.parse);
	assert.deepEqual(
		rows
			.filter(({ event, source }) => event === "mirror_operation" && source)
			.map(({ stage, source, attempt }) => [stage, source, attempt]),
		[
			["source_platform", 1, 1],
			["source_platform", 1, 2],
			["source_platform", 2, 1],
			["copy", 2, 1],
			["target_readback", 2, 1],
		],
	);
	assert.doesNotMatch(
		result.stdout + result.stderr + JSON.stringify(saved) + summary,
		/(registry|first|second)\.example|private-source|fixture-private-|fixture-source-read-error/u,
	);
});

test("copy CLI reports readback before failing a mismatched digest", (t) => {
	const { result, image } = runCopyCli(t, {
		sources: ["second.example/agent-infra"],
		badReadback: true,
	});
	assert.equal(result.status, 1);
	assert.equal(image.reason, "MIRROR_DIGEST_MISMATCH");
	const rows = result.stdout.trim().split("\n").map(JSON.parse);
	assert.deepEqual(
		rows
			.filter(({ event }) => event !== "mirror_copy_diagnostic")
			.slice(-3)
			.map(({ stage, status }) => stage ?? status),
		["target_readback", "failed", "failed"],
	);
	assert.doesNotMatch(
		result.stdout + result.stderr,
		/fixture-altered-manifest/u,
	);
});

test("copy accepts the exact protected p2 target and publishes a slot-scoped receipt", (t) => {
	const { result, saved } = runCopyCli(t, {
		sources: ["second.example/agent-infra"],
		stderr: "",
		targetSlot: "p2",
	});
	assert.equal(result.status, 0, result.stderr);
	assert.equal(saved.status, "passed");
	assert.equal(saved.schemaVersion, 2);
	assert.equal(saved.previewSlot, "p2");
	assert(!JSON.stringify(saved).includes("registry.example"));
	assert.deepEqual(
		result.stdout
			.trim()
			.split("\n")
			.map(JSON.parse)
			.filter(({ event }) => event !== "mirror_copy_diagnostic")
			.map(({ stage, status }) => stage ?? status),
		[
			"processing",
			"target_manifest",
			"source_platform",
			"copy",
			"target_readback",
			"copied",
			"passed",
		],
	);
});

test("a verified historical p1 plan can still publish a scoped receipt without target proof", (t) => {
	const { result, saved } = runCopyCli(t, {
		sources: ["second.example/agent-infra"],
		stderr: "",
		historical: true,
	});
	assert.equal(result.status, 0, result.stderr);
	assert.equal(saved.status, "passed");
	assert.equal(saved.previewSlot, "p1");
	assert.equal(saved.schemaVersion, 2);
	assert.equal(saved.sourceSha, sha);
});

test("copy CLI falls back without retrying an OCI DIGEST_INVALID response", (t) => {
	const sources = ["first.example/agent-infra", "second.example/agent-infra"];
	const { result, calls, image, digest } = runCopyCli(t, {
		sources,
		stderr: "DIGEST_INVALID: provided digest did not match uploaded content",
	});
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(
		calls,
		sources.map((source) => `${source}/web@${digest}`),
	);
	assert.equal(image.status, "copied");
});

for (const [stderr, timeout, reason, attempts] of [
	["registry.example: 401 UNAUTHORIZED", true, "MIRROR_TARGET_TIMEOUT", 3],
	["", true, "MIRROR_REGISTRY_TIMEOUT", 3],
	["first.example: copying manifest", true, "MIRROR_SOURCE_TIMEOUT", 3],
	[
		"registry.example: 401 UNAUTHORIZED",
		false,
		"MIRROR_TARGET_UNAUTHORIZED",
		1,
	],
	["registry.example: 403 DENIED", false, "MIRROR_TARGET_DENIED", 1],
	["DIGEST_INVALID", false, "MIRROR_DIGEST_MISMATCH", 1],
]) {
	test(`copy CLI reports ${reason} after ${attempts} attempt(s)`, (t) => {
		const source = "first.example/agent-infra";
		const { result, calls, image, digest } = runCopyCli(t, {
			sources: [source],
			stderr,
			timeout,
		});
		assert.equal(result.status, 1, result.stderr);
		assert.equal(image.reason, reason);
		assert.deepEqual(calls, Array(attempts).fill(`${source}/web@${digest}`));
	});
}

test("rejects bytes a source mirror altered", async () => {
	const digest = digestOf("manifest-of-web");
	const plan = {
		schemaVersion: 1,
		status: "planned",
		sourceSha: sha,
		images: [{ name: "web", digest, source: `${ghcr}/web@${digest}` }],
	};
	const registry = fakeRegistry({}, { copied: "tampered" });
	const receipt = await mirrorImages(
		plan,
		"registry.example/x",
		registry,
		() => 0,
		["mirror-a.example/agoraio-extensions/agent-infra", ghcr],
	);
	assert.equal(
		registry.calls.filter(([operation]) => operation === "copy").length,
		1,
	);
	assert.deepEqual(
		receipt.images.map((image) => image.reason),
		["MIRROR_DIGEST_MISMATCH"],
	);
});

test("attributes a failure to a configured source mirror host", () => {
	assert.equal(
		copyFailureReason(
			"Error: GET https://mirror-a.example/v2/x/blobs/sha256:abc: i/o timeout",
			"registry.example",
			["mirror-a.example"],
		),
		"MIRROR_SOURCE_TIMEOUT",
	);
});

// #5073: a registry double that keeps blobs per repository. A copy reads from
// the source only the blobs its target repository does not hold yet, as crane
// does; a mount puts a blob a sibling repository holds into the target.
function blobRegistry({ mount = "mount", present = [], shared = 2 } = {}) {
	const digest = (text) =>
		`sha256:${createHash("sha256").update(text).digest("hex")}`;
	const blob = (name) => digest(`blob ${name}`);
	const layers = {
		"agent-runtime-claude": [
			...Array.from({ length: shared }, (_, index) => `shared-${index + 1}`),
			"claude",
		],
		"agent-runtime-codex": [
			...Array.from({ length: shared }, (_, index) => `shared-${index + 1}`),
			"codex",
		],
	};
	const manifests = Object.fromEntries(
		Object.entries(layers).map(([name, parts]) => [
			name,
			JSON.stringify({
				schemaVersion: 2,
				mediaType: "application/vnd.oci.image.manifest.v1+json",
				config: { digest: blob(`${name} config`) },
				layers: parts.map((part) => ({ digest: blob(part) })),
			}),
		]),
	);
	const images = Object.entries(manifests).map(([name, text]) => ({
		name,
		digest: digest(text),
		source: `ghcr.io/agoraio-extensions/agent-infra/${name}@${digest(text)}`,
	}));
	const prefix = "registry.example/project/agent";
	const repositories = new Map();
	const stored = new Map();
	const holds = (repository) => {
		if (!repositories.has(repository)) repositories.set(repository, new Set());
		return repositories.get(repository);
	};
	const nameOf = (reference) => reference.split("@")[0].split("/").at(-1);
	const blobsOf = (name) => JSON.parse(manifests[name]);
	const allBlobs = (name) => [
		blobsOf(name).config.digest,
		...blobsOf(name).layers.map((layer) => layer.digest),
	];
	for (const name of present) {
		const image = images.find((item) => item.name === name);
		stored.set(`${prefix}/${name}@${image.digest}`, manifests[name]);
		for (const item of allBlobs(name)) holds(`${prefix}/${name}`).add(item);
	}
	const reads = [];
	const mounts = [];
	const registry = {
		manifest: (reference) => stored.get(reference),
		platform: (reference) => ({
			mediaType: "application/vnd.oci.image.manifest.v1+json",
			os: "linux",
			architecture: "amd64",
			blobs: allBlobs(nameOf(reference)),
		}),
		copy(source, _tag, pinned) {
			const name = nameOf(source);
			const repository = pinned.split("@")[0];
			for (const item of allBlobs(name))
				if (!holds(repository).has(item)) {
					reads.push(`${name} ${item}`);
					holds(repository).add(item);
				}
			stored.set(pinned, manifests[name]);
		},
	};
	if (mount !== "none")
		registry.mount = (repository, item, from) => {
			if (mount === "throws") throw new Error("connection reset");
			if (mount === "declines" || !holds(from).has(item)) return false;
			mounts.push(
				`${from.split("/").at(-1)} -> ${repository.split("/").at(-1)} ${item}`,
			);
			holds(repository).add(item);
			return true;
		};
	const plan = {
		schemaVersion: 1,
		status: "planned",
		sourceSha: "a".repeat(40),
		images,
	};
	return { registry, plan, prefix, reads, mounts, blob, stored, images };
}

function publicationBlobRegistry({
	mount = "mount",
	imageNames = ["agent-runtime-host", "agent-runtime-codex"],
	targetShared = true,
} = {}) {
	const digest = (text) =>
		`sha256:${createHash("sha256").update(text).digest("hex")}`;
	const blob = (name) => digest(`publication blob ${name}`);
	const sharedSmall = blob("shared-small");
	const shared = blob("shared");
	const layers = Object.fromEntries(
		imageNames.map((name) => [
			name,
			name === "agent-runtime-host"
				? ["shared-small", "shared", "host"]
				: name === "agent-runtime-codex"
					? ["shared-small", "shared", "codex"]
					: [name],
		]),
	);
	const manifests = Object.fromEntries(
		Object.entries(layers).map(([name, parts]) => {
			const manifest = JSON.stringify({
				schemaVersion: 2,
				mediaType: "application/vnd.oci.image.manifest.v1+json",
				config: { digest: blob(`${name} config`), size: 100 },
				layers: parts.map((part) => ({
					digest: blob(part),
					size: part === "shared" ? 600 : part === "shared-small" ? 100 : 2_000,
				})),
			});
			return [name, manifest];
		}),
	);
	const images = Object.entries(manifests).map(([name, text]) => ({
		name,
		digest: digest(text),
		source: `${ghcr}/${name}@${digest(text)}`,
	}));
	const prefix = "registry.example/project/agent";
	const stored = new Map();
	const repositories = new Map();
	const holds = (repository) => {
		if (!repositories.has(repository)) repositories.set(repository, new Set());
		return repositories.get(repository);
	};
	const nameOf = (reference) => reference.split("@")[0].split("/").at(-1);
	const allBlobs = (name) => [
		JSON.parse(manifests[name]).config.digest,
		...JSON.parse(manifests[name]).layers.map((layer) => layer.digest),
	];
	if (targetShared) {
		holds(`${prefix}/agent-runtime-codex`).add(sharedSmall);
		holds(`${prefix}/agent-runtime-codex`).add(shared);
	}
	const reads = [];
	const mounts = [];
	const platformReads = [];
	const progressEvents = [];
	let clock = 0;
	const registry = {
		manifest(reference) {
			return stored.get(reference);
		},
		platform(reference) {
			const name = nameOf(reference);
			platformReads.push(name);
			if (name === "agent-runtime-codex") clock += 2_000;
			const bytes = manifests[name];
			return {
				mediaType: "application/vnd.oci.image.manifest.v1+json",
				os: "linux",
				architecture: "amd64",
				blobs: allBlobs(name),
				manifest: bytes,
			};
		},
		copy(source, _tag, pinned, deadline, progress) {
			const name = nameOf(source);
			const repository = pinned.split("@")[0];
			const missing = allBlobs(name).filter(
				(item) => !holds(repository).has(item),
			);
			const copyStarted = clock;
			const advance = (duration) => {
				let remaining = duration;
				while (remaining > 0) {
					const step = Math.min(60_000, remaining);
					if (clock + step > deadline) {
						clock = deadline;
						throw new Error("MIRROR_TOTAL_TIMEOUT");
					}
					clock += step;
					remaining -= step;
					if (name === "agent-runtime-host") {
						const event = {
							elapsedMs: clock - copyStarted,
							processRead: "advanced",
						};
						progressEvents.push({ name, ...event });
						progress?.(event);
					}
				}
			};
			if (name === "agent-runtime-host" && missing.includes(shared)) {
				advance(600_000);
				reads.push(`${name} ${shared}`);
				holds(repository).add(shared);
			}
			advance(name === "agent-runtime-host" ? 4_100_000 : 20_000);
			for (const item of missing) {
				if (item === shared) continue;
				reads.push(`${name} ${item}`);
				holds(repository).add(item);
			}
			stored.set(pinned, manifests[name]);
		},
	};
	if (mount !== "none") {
		registry.mount = (repository, item, from) => {
			clock += 1_000;
			mounts.push({ repository, item, from, result: mount });
			if (mount === "throws") throw new Error("fixture mount failure");
			if (mount === "202" || !holds(from).has(item)) return false;
			holds(repository).add(item);
			return true;
		};
	}
	return {
		registry,
		plan: {
			schemaVersion: 1,
			status: "planned",
			publication: { run: "1", attempt: "1" },
			sourceSha: "a".repeat(40),
			images,
		},
		prefix,
		clock: () => clock,
		setClock: (value) => {
			clock = value;
		},
		reads,
		mounts,
		platformReads,
		progressEvents,
		shared,
		sharedSmall,
		images,
	};
}

const receiptRows = (receipt) => ({
	status: receipt.status,
	images: receipt.images.map(({ name, digest, status, reason }) => ({
		name,
		digest,
		status,
		reason,
	})),
});

test("layers a sibling repository already holds are mounted, not read from the source again", async () => {
	for (const present of [[], ["agent-runtime-claude"]]) {
		const world = blobRegistry({ present });
		const receipt = await mirrorImages(
			world.plan,
			world.prefix,
			world.registry,
		);
		assert.equal(receipt.status, "passed", String(present));
		const shared = ["shared-1", "shared-2"].map(world.blob);
		assert.deepEqual(
			world.mounts,
			shared.map(
				(item) => `agent-runtime-claude -> agent-runtime-codex ${item}`,
			),
			String(present),
		);
		// The codex copy reads only its own config and layer from the source.
		assert.deepEqual(
			world.reads.filter((line) => line.startsWith("agent-runtime-codex ")),
			["agent-runtime-codex config", "codex"].map(
				(part) => `agent-runtime-codex ${world.blob(part)}`,
			),
			String(present),
		);
		// The target ends with the same digests.
		for (const image of world.images)
			assert.equal(
				createHash("sha256")
					.update(
						world.stored.get(`${world.prefix}/${image.name}@${image.digest}`),
					)
					.digest("hex"),
				image.digest.slice(7),
			);
	}
});

test("a publication host pre-mounts the largest shared layer from the next runtime", async () => {
	const imageNames = [
		"agent-runtime-host",
		"agent-runtime-codex",
		"agent-runtime-claude",
		"agent-runtime-opencode",
		"agent-runtime-pi",
		"custom-agent-base",
		"web",
		"platform-api",
		"platform-worker",
		"enterprise-directory-sync",
		"agents-anywhere-adapter",
		"ack-4438-receiver",
	];
	const before = publicationBlobRegistry({ mount: "none", imageNames });
	const beforeReceipt = await mirrorImages(
		before.plan,
		before.prefix,
		before.registry,
		before.clock,
		undefined,
		undefined,
		() => {},
	);
	assert.equal(beforeReceipt.status, "failed");
	assert.deepEqual(
		beforeReceipt.images.map(({ name, status, reason }) => [
			name,
			status,
			reason,
		]),
		[
			["agent-runtime-host", "failed", "MIRROR_TOTAL_TIMEOUT"],
			...imageNames
				.slice(1)
				.map((name) => [name, "failed", "MIRROR_NOT_STARTED"]),
		],
	);
	assert.equal(before.clock(), mirrorBudgetMs);
	assert.ok(before.progressEvents.length >= 70, before.progressEvents.length);

	const after = publicationBlobRegistry({ imageNames });
	const afterReceipt = await mirrorImages(
		after.plan,
		after.prefix,
		after.registry,
		after.clock,
		undefined,
		undefined,
		() => {},
	);
	assert.equal(afterReceipt.status, "passed");
	assert.equal(after.clock(), 4_325_000);
	assert.ok(after.progressEvents.length >= 68, after.progressEvents.length);
	assert.equal(
		after.platformReads.filter((name) => name === "agent-runtime-codex").length,
		1,
	);
	const hostMounts = after.mounts.filter(
		({ repository }) => repository === `${after.prefix}/agent-runtime-host`,
	);
	assert.equal(hostMounts.length, 1);
	assert.equal(hostMounts[0].from, `${after.prefix}/agent-runtime-codex`);
	assert.equal(hostMounts[0].item, after.shared);
	assert.equal(hostMounts[0].result, "mount");
	assert.equal(
		hostMounts.some(({ item }) => item === after.sharedSmall),
		false,
	);
	assert.equal(
		after.reads.some((read) => read === `agent-runtime-host ${after.shared}`),
		false,
	);
	assert.equal(
		after.reads.some(
			(read) => read === `agent-runtime-host ${after.sharedSmall}`,
		),
		true,
	);
	for (const image of after.images) {
		const result = afterReceipt.images.find(({ name }) => name === image.name);
		assert.equal(result?.digest, image.digest);
		assert.equal(result?.status, "copied");
		assert.equal(
			digestOf(
				after.registry.manifest(
					`${after.prefix}/${image.name}@${image.digest}`,
				),
			),
			image.digest,
		);
	}
});

test("a pre-mount 202 falls back to the original host copy and leaves later items unstarted", async () => {
	const world = publicationBlobRegistry({ mount: "202" });
	const receipt = await mirrorImages(
		world.plan,
		world.prefix,
		world.registry,
		world.clock,
	);
	assert.equal(receipt.status, "failed");
	assert.deepEqual(
		receipt.images.map(({ name, status, reason }) => [name, status, reason]),
		[
			["agent-runtime-host", "failed", "MIRROR_TOTAL_TIMEOUT"],
			["agent-runtime-codex", "failed", "MIRROR_NOT_STARTED"],
		],
	);
	assert.equal(world.mounts.length, 1);
	assert.equal(world.mounts[0].result, "202");
});

test("publication prefetch failures are bounded, classified and visible without raw details", async () => {
	for (const [label, configure, expected] of [
		[
			"target layer missing",
			(world) => publicationBlobRegistry({ targetShared: false }),
			"fallback",
		],
		[
			"source unreadable",
			(world) => {
				const original = world.registry.platform;
				world.registry.platform = (reference, deadline) =>
					reference.includes("agent-runtime-codex@")
						? (() => {
								throw new Error("fixture source failure");
							})()
						: original(reference, deadline);
				return world;
			},
			"source_unreadable",
		],
		[
			"source timeout",
			(world) => {
				const original = world.registry.platform;
				world.registry.platform = (reference, deadline) => {
					if (reference.includes("agent-runtime-codex@")) {
						world.setClock(deadline);
						throw new Error("fixture source timeout");
					}
					return original(reference, deadline);
				};
				return world;
			},
			"source_timeout",
		],
		[
			"manifest mismatch",
			(world) => {
				const original = world.registry.platform;
				world.registry.platform = (reference, deadline) =>
					reference.includes("agent-runtime-codex@")
						? {
								...original(reference, deadline),
								manifest: "fixture wrong manifest",
							}
						: original(reference, deadline);
				return world;
			},
			"manifest_invalid",
		],
		[
			"platform mismatch",
			(world) => {
				const original = world.registry.platform;
				world.registry.platform = (reference, deadline) =>
					reference.includes("agent-runtime-codex@")
						? { ...original(reference, deadline), architecture: "arm64" }
						: original(reference, deadline);
				return world;
			},
			"platform_invalid",
		],
		[
			"mount failure",
			(world) => publicationBlobRegistry({ mount: "throws" }),
			"fallback",
		],
	]) {
		const seed = publicationBlobRegistry();
		const world = configure(seed);
		const events = [];
		const receipt = await mirrorImages(
			world.plan,
			world.prefix,
			world.registry,
			world.clock,
			undefined,
			undefined,
			(_name, progress) => {
				if (progress.event === "mirror_prefetch") events.push(progress);
			},
		);
		assert.equal(receipt.status, "failed", label);
		assert.equal(events.length, 1, label);
		assert.equal(events[0].status, expected, label);
		assert.deepEqual(
			Object.keys(events[0]).sort(),
			["event", "source", "status"],
			label,
		);
		assert.ok(!JSON.stringify(events).includes("fixture"), label);
	}
});

test("a mount that fails or is declined leaves the copy to read the layer from the source as before", async () => {
	const before = blobRegistry({ mount: "none" });
	const expected = receiptRows(
		await mirrorImages(before.plan, before.prefix, before.registry),
	);
	for (const mount of ["declines", "throws"]) {
		const world = blobRegistry({ mount });
		const receipt = await mirrorImages(
			world.plan,
			world.prefix,
			world.registry,
		);
		assert.deepEqual(receiptRows(receipt), expected, mount);
		assert.deepEqual(world.reads, before.reads, mount);
		assert.deepEqual(world.mounts, [], mount);
	}
	// A failing copy keeps its error code with or without mounts.
	for (const mount of ["none", "declines", "mount"]) {
		const world = blobRegistry({ mount });
		world.registry.copy = () => {
			throw new Error("MIRROR_TARGET_DENIED");
		};
		const receipt = await mirrorImages(
			world.plan,
			world.prefix,
			world.registry,
		);
		assert.deepEqual(
			receipt.images.map((image) => image.reason),
			["MIRROR_TARGET_DENIED", "MIRROR_TARGET_DENIED"],
			mount,
		);
	}
});

test("a cross-repository mount answers the registry's own Bearer challenge and cancels an upload it did not ask for", async () => {
	const digest = `sha256:${"b".repeat(64)}`;
	const credentials = { username: "robot", password: "secret-password" };
	const repository = "registry.example/project/agent/agent-runtime-codex";
	const from = "registry.example/project/agent/agent-runtime-claude";
	const fake = (answer) => {
		const calls = [];
		const request = async (url, options) => {
			const target = new URL(url);
			calls.push({
				method: options.method ?? "GET",
				url: target,
				authorization: options.headers.authorization,
			});
			if (target.pathname === "/service/token")
				return new Response(JSON.stringify({ token: "scoped-token" }), {
					status: 200,
				});
			if (options.method === "DELETE")
				return new Response(null, { status: 204 });
			if (options.headers.authorization.startsWith("Basic"))
				return new Response(null, {
					status: 401,
					headers: {
						"www-authenticate": `Bearer realm="${answer.realm}",service="harbor-registry"`,
					},
				});
			return new Response(null, {
				status: answer.status,
				headers: {
					location:
						answer.location ??
						"/v2/project/agent/agent-runtime-codex/blobs/uploads/123",
				},
			});
		};
		return { calls, request };
	};
	const realm = "https://registry.example/service/token";
	const mounted = fake({ realm, status: 201 });
	assert.equal(
		await mountBlob(
			repository,
			digest,
			from,
			credentials,
			Number.MAX_SAFE_INTEGER,
			() => 0,
			mounted.request,
		),
		true,
	);
	const [, token, post] = mounted.calls;
	assert.deepEqual(token.url.searchParams.getAll("scope"), [
		"repository:project/agent/agent-runtime-codex:pull,push",
		"repository:project/agent/agent-runtime-claude:pull",
	]);
	assert.equal(post.authorization, "Bearer scoped-token");
	assert.equal(post.url.searchParams.get("mount"), digest);
	assert.equal(
		post.url.searchParams.get("from"),
		"project/agent/agent-runtime-claude",
	);
	// 202 opens an upload instead: it is closed and the blob is left to the copy.
	const declined = fake({ realm, status: 202 });
	assert.equal(
		await mountBlob(
			repository,
			digest,
			from,
			credentials,
			Number.MAX_SAFE_INTEGER,
			() => 0,
			declined.request,
		),
		false,
	);
	assert.equal(declined.calls.at(-1).method, "DELETE");
	assert.equal(declined.calls.at(-1).url.host, "registry.example");
	// A token service on another host never gets the credentials.
	const elsewhere = fake({
		realm: "https://tokens.example/token",
		status: 201,
	});
	assert.equal(
		await mountBlob(
			repository,
			digest,
			from,
			credentials,
			Number.MAX_SAFE_INTEGER,
			() => 0,
			elsewhere.request,
		),
		false,
	);
	assert.deepEqual(
		elsewhere.calls.map((call) => call.url.host),
		["registry.example"],
	);
	// Repositories on different hosts are not mounted.
	const other = fake({ realm, status: 201 });
	assert.equal(
		await mountBlob(
			repository,
			digest,
			"ghcr.io/agoraio-extensions/agent-infra/x",
			credentials,
			Number.MAX_SAFE_INTEGER,
			() => 0,
			other.request,
		),
		false,
	);
	assert.deepEqual(other.calls, []);
});

// #5073 round 1: mounting only saves source reads, so a slow or failing
// registry must leave the copies the time they had before.
// A mount that takes `ms`, cut off at its deadline like mountBlob's request.
function simulateMountDelay(clock, limit, ms, answer) {
	if (clock.at + ms > limit) {
		clock.at = limit;
		throw new Error("MIRROR_TARGET_TIMEOUT");
	}
	clock.at += ms;
	return answer;
}

test("a slow or failing mount stops early and leaves the copies their time", async () => {
	const expected = (world) =>
		world.images.map((image) => ({ name: image.name, status: "copied" }));
	for (const [label, behave] of [
		// Every mount hangs until its deadline, then fails.
		[
			"hangs",
			(clock, limit) => {
				clock.at = limit;
				throw new Error("MIRROR_TARGET_TIMEOUT");
			},
		],
		// Every mount is declined after 30 seconds.
		[
			"declines slowly",
			(clock, limit) => simulateMountDelay(clock, limit, 30_000, false),
		],
		// Every mount succeeds, but takes 50 seconds.
		[
			"mounts slowly",
			(clock, limit) => simulateMountDelay(clock, limit, 50_000, true),
		],
	]) {
		const world = blobRegistry({ shared: 36 });
		const clock = { at: 0 };
		const limits = [];
		world.registry.mount = (_repository, _digest, _from, limit) => {
			limits.push(limit - clock.at);
			return behave(clock, limit);
		};
		const receipt = await mirrorImages(
			world.plan,
			world.prefix,
			world.registry,
			() => clock.at,
		);
		assert.deepEqual(
			receipt.images.map(({ name, status }) => ({ name, status })),
			expected(world),
			label,
		);
		// Mounts took at most their share of the run, which leaves the
		// rest of the budget to the copies.
		assert.ok(clock.at <= mirrorMountBudgetMs, `${label}: ${clock.at}`);
		assert.ok(
			limits.every((limit) => limit <= mirrorMountBudgetMs),
			`${label}: ${limits}`,
		);
		assert.ok(
			limits.length <= Math.max(mirrorMountDeclines, 3),
			`${label}: ${limits.length} mounts`,
		);
	}
	// A mount that throws stops mounting for the run after one attempt.
	const failing = blobRegistry({ mount: "throws", shared: 36 });
	let calls = 0;
	const original = failing.registry.mount;
	failing.registry.mount = (...args) => {
		calls += 1;
		return original(...args);
	};
	await mirrorImages(failing.plan, failing.prefix, failing.registry);
	assert.equal(calls, 1);
});

// #5073 round 2: a mount and the copies run on one clock. Time a mount spends
// must not come out of the copies' budget, so a declined or failed mount
// leaves each image the result and error code it had without mounting.
test("a slow mount that is declined or fails leaves the copy its whole budget, with the result and error code it had without mounting", async () => {
	const run = async (mount, second) => {
		const world = blobRegistry({ mount: "none" });
		const clock = { at: 0 };
		// The first copy leaves 60 seconds of the budget; the second needs
		// `second` milliseconds and cannot run past its deadline.
		const costs = [mirrorBudgetMs - 60_000, second];
		const copy = world.registry.copy;
		world.registry.copy = (source, tag, pinned, deadline) => {
			const cost = costs.shift();
			if (clock.at + cost > deadline) {
				clock.at = deadline;
				throw new Error("MIRROR_TOTAL_TIMEOUT");
			}
			clock.at += cost;
			return copy(source, tag, pinned);
		};
		// Each mount takes 29 seconds and then is declined (202) or fails.
		if (mount !== "none")
			world.registry.mount = (_repository, _digest, _from, limit) => {
				const answer = simulateMountDelay(clock, limit, 29_000, false);
				if (mount === "fails") throw new Error("MIRROR_TARGET_TIMEOUT");
				return answer;
			};
		return receiptRows(
			await mirrorImages(
				world.plan,
				world.prefix,
				world.registry,
				() => clock.at,
			),
		);
	};
	for (const second of [40_000, 70_000]) {
		const before = await run("none", second);
		assert.equal(
			before.images[1].status,
			second < 60_000 ? "copied" : "failed",
		);
		for (const mount of ["declines", "fails"])
			assert.deepEqual(await run(mount, second), before, `${mount} ${second}`);
	}
});

test("only the target repository's own upload session is closed", async () => {
	const digest = `sha256:${"b".repeat(64)}`;
	const credentials = { username: "robot", password: "secret-password" };
	const repository = "registry.example/project/agent/agent-runtime-codex";
	const from = "registry.example/project/agent/agent-runtime-claude";
	for (const [location, closes] of [
		["/v2/project/agent/agent-runtime-codex/blobs/uploads/123", true],
		[
			"https://registry.example/v2/project/agent/agent-runtime-codex/blobs/uploads/9?_state=x",
			true,
		],
		["/v2/project/agent/agent-runtime-claude/blobs/uploads/123", false],
		["/v2/project/agent/agent-runtime-codex/manifests/latest", false],
		[
			"/v2/project/agent/agent-runtime-codex/blobs/uploads/123/../../../other",
			false,
		],
		["/api/v2.0/projects/project", false],
		[
			"https://elsewhere.example/v2/project/agent/agent-runtime-codex/blobs/uploads/1",
			false,
		],
	]) {
		const calls = [];
		const request = async (url, options) => {
			calls.push(options.method ?? "GET");
			return options.method === "DELETE"
				? new Response(null, { status: 204 })
				: new Response(null, { status: 202, headers: { location } });
		};
		assert.equal(
			await mountBlob(
				repository,
				digest,
				from,
				credentials,
				Number.MAX_SAFE_INTEGER,
				() => 0,
				request,
			),
			false,
			location,
		);
		assert.equal(calls.includes("DELETE"), closes, location);
	}
});

test("one-image backfill mounts the requested layer from a sibling already in the registry", async () => {
	const world = blobRegistry({ present: ["agent-runtime-claude"], shared: 1 });
	const target = world.images.find(
		({ name }) => name === "agent-runtime-codex",
	);
	const layer = world.blob("shared-1");
	const manifest = JSON.stringify({
		schemaVersion: 2,
		mediaType: "application/vnd.oci.image.manifest.v1+json",
		config: { digest: world.blob("agent-runtime-codex config") },
		layers: [{ digest: layer }, { digest: world.blob("codex") }],
	});
	assert.equal(digestOf(manifest), target.digest);
	const platform = world.registry.platform;
	world.registry.platform = (...args) => ({ ...platform(...args), manifest });
	const copy = world.registry.copy;
	world.registry.copy = (...args) => {
		copy(...args);
		if (world.reads.includes(target.name + " " + layer))
			throw new Error("MIRROR_SOURCE_UNREADABLE");
	};

	const plan = parseMirrorReferences(target.source, {
		from: "agent-runtime-claude",
		layer,
	});
	const receipt = await mirrorImages(plan, world.prefix, world.registry);
	assert.deepEqual(
		receipt.images.map(({ name, status }) => [name, status]),
		[[target.name, "copied"]],
	);
	assert.deepEqual(world.mounts, [
		"agent-runtime-claude -> agent-runtime-codex " + layer,
	]);
	assert.ok(!world.reads.includes(target.name + " " + layer));
});

test("plan and copy bind one-image reuse to the exact manual request before crane", async (t) => {
	const directory = mkdtempSync(join(tmpdir(), "mirror-reuse-source-mode-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const cli = fileURLToPath(
		new URL("../deploy/release/image-mirror.ts", import.meta.url),
	);
	const path = join(directory, "plan.json");
	const receipt = join(directory, "receipt.json");
	const marker = join(directory, "crane-called");
	const crane = join(directory, "crane");
	writeFileSync(crane, '#!/bin/sh\n: > "$CRANE_MARKER"\nexit 1\n', {
		mode: 0o700,
	});
	const env = {
		...process.env,
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REF: "refs/heads/main",
		PUBLISH_RUN_ID: "",
		PUBLISH_ATTEMPT: "",
		MIRROR_REFERENCES: `${ghcr}/agent-runtime-codex@${digestOf("image")}`,
		MIRROR_REUSE_FROM: "agent-runtime-opencode",
		MIRROR_REUSE_LAYER: digestOf("layer"),
		MIRROR_SOURCE_MODE: "configured-1",
		MIRROR_SOURCE_PREFIXES: "first.example/source second.example/source",
		MIRROR_REPOSITORY_PREFIX: "registry.example/project",
		CRANE_BIN: crane,
		CRANE_MARKER: marker,
	};
	const run = (args, overrides = {}) =>
		spawnSync(process.execPath, [cli, ...args], {
			env: { ...env, ...overrides },
			encoding: "utf8",
		});
	const planned = run(["plan", path]);
	assert.equal(planned.status, 0, planned.stderr);
	const admitted = JSON.parse(readFileSync(path, "utf8"));
	for (const [change, error] of [
		[{ MIRROR_REUSE_FROM: "" }, "MIRROR_REUSE_INVALID"],
		[{ MIRROR_REUSE_LAYER: "" }, "MIRROR_REUSE_INVALID"],
		[{ MIRROR_REUSE_FROM: "agent-runtime-codex" }, "MIRROR_REUSE_INVALID"],
		[
			{ MIRROR_REUSE_FROM: "registry.example/project/agent-runtime-opencode" },
			"MIRROR_REUSE_INVALID",
		],
		[{ MIRROR_REUSE_FROM: "custom-agent-base" }, "MIRROR_REUSE_INVALID"],
		[
			{ MIRROR_REUSE_LAYER: digestOf("layer").toUpperCase() },
			"MIRROR_REUSE_INVALID",
		],
		[
			{
				MIRROR_REFERENCES: `${env.MIRROR_REFERENCES} ${env.MIRROR_REFERENCES}`,
			},
			"MIRROR_REUSE_INVALID",
		],
		[
			{ MIRROR_REFERENCES: env.MIRROR_REFERENCES + "@extra" },
			"MIRROR_REUSE_INVALID",
		],
		[
			{
				MIRROR_REFERENCES: env.MIRROR_REFERENCES.replace(
					"agent-runtime-codex",
					"web",
				),
			},
			"MIRROR_REUSE_INVALID",
		],
		[
			{
				MIRROR_REFERENCES: env.MIRROR_REFERENCES.replace(
					"ghcr.io/",
					"other.example/",
				),
			},
			"MIRROR_REFERENCES_INVALID",
		],
		[{ PUBLISH_RUN_ID: "1" }, "MIRROR_REUSE_INVALID"],
		[{ PUBLISH_ATTEMPT: "1" }, "MIRROR_REUSE_INVALID"],
		[{ PREVIEW_SLOT: "p1" }, "MIRROR_REUSE_INVALID"],
		[{ GITHUB_REF: "refs/heads/other" }, "MIRROR_REUSE_INVALID"],
		[{ GITHUB_EVENT_NAME: "workflow_run" }, "MIRROR_REUSE_INVALID"],
	]) {
		const result = run(["plan", path], change);
		assert.equal(result.status, 1, JSON.stringify(change));
		assert.equal(result.stderr.trim(), error, JSON.stringify(change));
		assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), admitted);
	}
	for (const change of [
		{ sourceMode: "configured-2" },
		{ sourceMode: undefined },
		{ reuse: undefined },
		{ reuse: { ...admitted.reuse, from: "agent-runtime-pi" } },
		{ reuse: { ...admitted.reuse, layer: digestOf("different layer") } },
		{ images: [...admitted.images, ...admitted.images] },
		{
			images: [
				{
					...admitted.images[0],
					name: "agent-runtime-host",
					source: env.MIRROR_REFERENCES.replace(
						"agent-runtime-codex",
						"agent-runtime-host",
					),
				},
			],
		},
		{ publication: { run: "1", attempt: "1" } },
		{ previewSlot: "p1" },
		{ historicalScopedPreview: true },
		{ previewRegistryPrefixSha256: "0".repeat(64) },
	]) {
		const forged = { ...admitted, ...change };
		writeFileSync(path, JSON.stringify(forged));
		const result = run(["copy", path, receipt]);
		assert.equal(result.status, 1, JSON.stringify(change));
		assert.equal(
			result.stderr.trim(),
			"MIRROR_REUSE_INVALID",
			JSON.stringify(change),
		);
		assert.throws(() => statSync(marker), { code: "ENOENT" });
		assert.throws(() => statSync(receipt), { code: "ENOENT" });
		if (
			change.publication ||
			change.previewSlot ||
			change.historicalScopedPreview ||
			change.previewRegistryPrefixSha256 ||
			change.images?.length > 1
		)
			await assert.rejects(
				() => mirrorImages(forged, env.MIRROR_REPOSITORY_PREFIX, {}),
				/MIRROR_REUSE_INVALID/u,
			);
	}
});
