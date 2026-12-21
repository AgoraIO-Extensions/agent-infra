import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { selectDeploymentReleaseInputs } from "../deploy/ack/deployment-release-inputs.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const publishedPrefix = "published.example.invalid/project";
const pullPrefix = "pull.example.invalid/mirror";
const source = "a".repeat(40);
const digest = (digit) => `sha256:${digit.repeat(64)}`;
const images = {
	"templates-amd64": {
		codex: "agent-runtime-codex",
		claude: "agent-runtime-claude",
		opencode: "agent-runtime-opencode",
		pi: "agent-runtime-pi",
	},
	"runtime-host": { runtimeHost: "agent-runtime-host" },
	"platform-amd64": {
		web: "web",
		platformApi: "platform-api",
		platformWorker: "platform-worker",
		enterpriseDirectorySync: "enterprise-directory-sync",
	},
};

function fixture(t, environment = "prod") {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "deployment-release-inputs-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const laneFile = join(root, "environments", environment, "lane.json");
	const releaseFile = join(root, "selected.json");
	const save = (file, value) => {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			typeof value === "string" ? value : JSON.stringify(value),
		);
	};
	const lane = {
		environment,
		release: "agent-infra",
		namespace:
			environment === "prod"
				? "agent-infra"
				: `agent-infra-preview-${environment}`,
		cluster: { kubeSystemUid: "fixture-cluster" },
		source: { repository, sha: "b".repeat(40) },
		images: {
			pullPrefix,
			releasePullPrefix: `${pullPrefix}/preview/${environment}`,
			pullSecret: "fixture-pull",
			retainedTemplateReleases: [],
		},
		standardTemplateRegistry: { repositories: ["mirror/agent-runtime-codex"] },
	};
	const release = {
		version: "v0.1.18",
		source: { repository, sha: source, releaseRun: 42, attempt: 1 },
		manifests: Object.fromEntries(
			Object.entries(images).map(([name, rows]) => [
				name,
				{
					schemaVersion: 1,
					commitSha: source,
					platform: "linux/amd64",
					images: Object.fromEntries(
						Object.entries(rows).map(([key, image], i) => [
							key,
							{
								repository: `${publishedPrefix}/${image}`,
								digest: digest(String(i + 1)),
							},
						]),
					),
				},
			]),
		),
	};
	if (environment !== "prod") {
		release.source.previewSlot = environment;
		release.source.branchSha256 = "c".repeat(64);
		release.manifests["runtime-host"].images.customBase = {
			repository: `${publishedPrefix}/custom-agent-base`,
			digest: digest("5"),
		};
	}
	save(laneFile, lane);
	save(releaseFile, release);
	const env = { AGENT_INFRA_RELEASE_FILE: releaseFile };
	const select = (options = {}) =>
		selectDeploymentReleaseInputs({
			root,
			environment,
			publishedPrefix,
			env,
			...options,
		});
	return { root, env, release, releaseFile, lane, laneFile, save, select };
}

test("selected release supersedes only lane source and preserves the original receipt", (t) => {
	const f = fixture(t);
	const selection = f.select({ expectedSourceSha: source });
	assert.deepEqual(selection.deploymentRelease(), f.release);
	assert.deepEqual(selection.environmentLane(), {
		...f.lane,
		source: f.release.source,
	});
	assert.deepEqual(
		selection.releaseManifest("templates-amd64"),
		f.release.manifests["templates-amd64"],
	);
	assert.equal(
		selection.releaseSha256,
		createHash("sha256").update(readFileSync(f.releaseFile)).digest("hex"),
	);
	selection.confirm();
});

test("historical file path is explicit and remains bound to the lane commit", (t) => {
	const f = fixture(t);
	delete f.env.AGENT_INFRA_RELEASE_FILE;
	assert.throws(() => f.select(), /AGENT_INFRA_RELEASE_FILE_REQUIRED/);
	const legacy = {
		...f.release.manifests["templates-amd64"],
		commitSha: f.lane.source.sha,
	};
	const path = join(f.root, "releases/templates-amd64.json");
	f.save(path, legacy);
	const selection = f.select({ allowLegacy: true });
	assert.equal(selection.deploymentRelease(), undefined);
	assert.deepEqual(selection.environmentLane(), f.lane);
	assert.deepEqual(selection.releaseManifest("templates-amd64"), legacy);
	f.save(path, { ...legacy, commitSha: source });
	assert.throws(() => selection.confirm(), /DEPLOY_RELEASE_INPUT_CHANGED/);
	assert.throws(
		() => f.select({ allowLegacy: true }).releaseManifest("templates-amd64"),
		/CACHE_RELEASE_SOURCE_MISMATCH/,
	);
});

test("a selected receipt cannot use historical files for missing or invalid manifests", (t) => {
	const f = fixture(t);
	f.save(
		join(f.root, "releases/templates-amd64.json"),
		f.release.manifests["templates-amd64"],
	);
	const mutations = [
		[(m) => delete m["templates-amd64"], /CACHE_RELEASE_SOURCE_MISMATCH/],
		[
			(m) => {
				m["templates-amd64"].commitSha = "b".repeat(40);
			},
			/CACHE_RELEASE_SOURCE_MISMATCH/,
		],
		[
			(m) => {
				m["templates-amd64"].platform = "linux/arm64";
			},
			/CACHE_RELEASE_SOURCE_MISMATCH/,
		],
		[(m) => delete m["templates-amd64"].images.pi, /CACHE_RELEASE_INCOMPLETE/],
		[
			(m) => {
				m["templates-amd64"].images.pi.digest = "bad";
			},
			/CACHE_RELEASE_DIGEST_INVALID/,
		],
		[
			(m) => {
				m["templates-amd64"].images.pi.repository =
					`${pullPrefix}/agent-runtime-pi`;
			},
			/IMAGE_REPOSITORY_NOT_PUBLISHED/,
		],
	];
	for (const [mutate, error] of mutations) {
		const receipt = structuredClone(f.release);
		mutate(receipt.manifests);
		f.save(f.releaseFile, receipt);
		assert.throws(
			() => f.select({ allowLegacy: true }).releaseManifest("templates-amd64"),
			error,
		);
	}
	assert.throws(
		() => f.select({ expectedSourceSha: "b".repeat(40) }),
		/DEPLOY_RELEASE_INVALID/,
	);
});

test("receipt and lane replacement are detected even when the bytes match", (t) => {
	const f = fixture(t);
	const selection = f.select();
	const clone = join(f.root, "replacement.json");
	f.save(clone, f.release);
	renameSync(clone, f.releaseFile);
	assert.throws(() => selection.confirm(), /DEPLOY_RELEASE_INPUT_CHANGED/);
	const next = f.select();
	f.save(f.laneFile, {
		...f.lane,
		cluster: { kubeSystemUid: "another-cluster" },
	});
	assert.throws(() => next.environmentLane(), /DEPLOY_RELEASE_INPUT_CHANGED/);
	const last = f.select();
	delete f.env.AGENT_INFRA_RELEASE_FILE;
	assert.throws(() => last.deploymentRelease(), /DEPLOY_RELEASE_INPUT_CHANGED/);
});

for (const environment of ["p1", "p2", "p3", "p4", "p5"]) {
	test(
		environment +
			" uses its selected release pull prefix and Registry repositories",
		(t) => {
			const f = fixture(t, environment);
			const lane = f.select().environmentLane();
			assert.equal(lane.images.pullPrefix, f.lane.images.releasePullPrefix);
			assert.deepEqual(lane.standardTemplateRegistry.repositories, [
				`mirror/preview/${environment}/agent-runtime-codex`,
			]);
			f.save(f.releaseFile, {
				...f.release,
				source: {
					...f.release.source,
					previewSlot: environment === "p1" ? "p2" : "p1",
				},
			});
			assert.throws(() => f.select(), /DEPLOY_RELEASE_INVALID/);
			f.save(f.releaseFile, f.release);
			f.save(f.laneFile, {
				...f.lane,
				images: { ...f.lane.images, retainedTemplateReleases: [{}] },
			});
			assert.throws(() => f.select(), /PREVIEW_RENDER_REGISTRY_INVALID/);
		},
	);
}
test("old p1 receipt uses the original pull path and cannot be read for production", (t) => {
	const f = fixture(t, "p1");
	delete f.release.source.previewSlot;
	f.release.source.branchSha256 = "b".repeat(64);
	f.save(f.releaseFile, f.release);
	assert.equal(f.select().environmentLane().images.pullPrefix, pullPrefix);
	delete f.release.source.branchSha256;
	f.save(f.releaseFile, f.release);
	assert.throws(() => f.select(), /DEPLOY_RELEASE_INVALID/);
	f.release.source.branchSha256 = "b".repeat(64);
	const prod = fixture(t);
	prod.save(prod.releaseFile, f.release);
	assert.throws(() => prod.select(), /DEPLOY_RELEASE_INVALID/);
});

function checkout(f, name) {
	const worktree = join(f.root, name);
	mkdirSync(worktree);
	const git = (...args) =>
		execFileSync("git", ["-C", worktree, ...args], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	git("init", "-q");
	f.save(join(worktree, "package.json"), {});
	f.save(join(worktree, "deploy/ack/chart/Chart.yaml"), "name: test\n");
	git("add", ".");
	git(
		"-c",
		"user.name=fixture",
		"-c",
		"user.email=fixture@example.invalid",
		"commit",
		"-qm",
		"fixture",
	);
	return { worktree, sha: git("rev-parse", "HEAD"), git };
}

test("production tools are the selected App checkout, separate from the protected dispatch", (t) => {
	const f = fixture(t);
	const app = checkout(f, "app");
	const dispatch = checkout(f, "dispatch");
	f.save(join(dispatch.worktree, "package.json"), { changed: true });
	dispatch.git("add", ".");
	dispatch.git(
		"-c",
		"user.name=fixture",
		"-c",
		"user.email=fixture@example.invalid",
		"commit",
		"-qm",
		"dispatch",
	);
	f.release.source.sha = app.sha;
	for (const manifest of Object.values(f.release.manifests))
		manifest.commitSha = app.sha;
	f.save(f.releaseFile, f.release);
	Object.assign(f.env, {
		AGENT_INFRA_SOURCE_WORKTREE: app.worktree,
		GITHUB_WORKSPACE: dispatch.worktree,
	});
	const selection = f.select();
	assert.deepEqual(selection.deploymentTools(), {
		worktree: app.worktree,
		toolsSha: app.sha,
	});
	f.env.AGENT_INFRA_SOURCE_WORKTREE = dispatch.worktree;
	assert.throws(() => selection.confirm(), /DEPLOY_RELEASE_INPUT_CHANGED/);
	assert.throws(
		() => f.select().deploymentTools(),
		/PRODUCTION_PREFLIGHT_SOURCE_INVALID/,
	);
	f.env.AGENT_INFRA_SOURCE_WORKTREE = app.worktree;
	f.save(join(app.worktree, "package.json"), { changed: true });
	assert.throws(
		() => f.select().deploymentTools(),
		/PRODUCTION_PREFLIGHT_SOURCE_INVALID/,
	);
});

test("p1 tools remain the protected dispatch and its own chart", (t) => {
	const f = fixture(t, "p1");
	const dispatch = checkout(f, "dispatch");
	Object.assign(f.env, {
		GITHUB_REPOSITORY: repository,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_SHA: dispatch.sha,
		GITHUB_WORKSPACE: dispatch.worktree,
		AGENT_INFRA_CHART_DIR: join(dispatch.worktree, "deploy/ack/chart"),
	});
	// Canonicalize the temporary checkout path as the realpath-based p1 contract does.
	const selection = f.select();
	const tools = selection.deploymentTools();
	assert.equal(tools.toolsSha, dispatch.sha);
	assert.equal(tools.worktree.endsWith("/dispatch"), true);
	f.env.GITHUB_REF_PROTECTED = "false";
	assert.throws(() => f.select().deploymentTools(), /P1_EXECUTOR_UNTRUSTED/);
	f.env.GITHUB_REF_PROTECTED = "true";
	f.env.AGENT_INFRA_CHART_DIR = dispatch.worktree;
	assert.throws(
		() => f.select().deploymentTools(),
		/P1_EXECUTOR_CHART_MISMATCH/,
	);
	f.env.AGENT_INFRA_CHART_DIR = join(dispatch.worktree, "deploy/ack/chart");
	f.save(join(dispatch.worktree, "untracked"), "unexpected");
	assert.throws(
		() => f.select().deploymentTools(),
		/P1_EXECUTOR_CHECKOUT_MISMATCH/,
	);
});

test("preview role rendering reproduces image-only legacy markers without touching placement tokens", (t) => {
	const f = fixture(t, "p1");
	const secrets = join(f.root, ".secrets/p1");
	const file = join(secrets, "config/api/configuration.mjs");
	const text =
		"/*@@IMAGE_BINDINGS@@*/ const codex={digest:'@@IMAGE_CODEX_DIGEST@@'/*@@IMAGE_CODEX_TRANSPORT@@*/};\n" +
		"// @@IMAGE_PREVIEW_PATH@@ @@IMAGE_REGISTRY_PREFIX@@ @@AGENT_INFRA_INSTALLATION_ID@@\n";
	f.save(file, text);
	const selection = f.select();
	assert.equal(selection.imageConfigurationDirectory(), undefined);
	assert.equal(
		selection.imageConfigurationModule("api"),
		" const codex={digest:'" +
			digest("1") +
			"'};\n// /preview/p1 ghcr.io @@AGENT_INFRA_INSTALLATION_ID@@\n",
	);
	f.save(file, "different");
	assert.throws(() => selection.confirm(), /DEPLOY_RELEASE_INPUT_CHANGED/);
});

test("production reads the registered release module and detects a changed bindings file", (t) => {
	const f = fixture(t);
	const secrets = join(f.root, ".secrets/prod");
	const directory = join(secrets, "release-config", source);
	const text = "/*@@IMAGE_BINDINGS@@*/const image='@@IMAGE_CODEX_DIGEST@@';\n";
	const roleFile = join(secrets, "config/worker/configuration.mjs");
	const pins = {
		digests: { CODEX: digest("1") },
		bindings: { worker: [{ templateId: "codex", imageDigest: digest("2") }] },
	};
	f.save(roleFile, text);
	f.save(join(directory, "image-bindings.json"), pins);
	f.save(join(secrets, "image-bindings.json"), {
		...pins,
		digests: { CODEX: digest("3") },
	});
	const selection = f.select();
	assert.equal(selection.imageConfigurationDirectory(), directory);
	assert.equal(
		selection.imageConfigurationModule("worker"),
		JSON.stringify(pins.bindings.worker[0]) +
			",const image='" +
			digest("1") +
			"';\n",
	);
	f.save(join(directory, "image-bindings.json"), {});
	assert.throws(() => selection.confirm(), /DEPLOY_RELEASE_INPUT_CHANGED/);
	rmSync(join(directory, "image-bindings.json"));
	assert.throws(
		() => f.select().imageConfigurationModule("worker"),
		/DEPLOY_RELEASE_INVALID/,
	);
	rmSync(directory, { recursive: true });
	const legacy = f.select();
	assert.equal(legacy.imageConfigurationDirectory(), undefined);
	assert.match(
		legacy.imageConfigurationModule("worker"),
		new RegExp(digest("3")),
	);
	f.save(join(directory, "image-bindings.json"), pins);
	assert.throws(() => legacy.confirm(), /DEPLOY_RELEASE_INPUT_CHANGED/);
});

test("preview rejects a missing or misbound custom base from its ten-image receipt", (t) => {
	const f = fixture(t, "p2");
	assert.deepEqual(f.select().deploymentRelease(), f.release);
	const missing = structuredClone(f.release);
	delete missing.manifests["runtime-host"].images.customBase;
	f.save(f.releaseFile, missing);
	assert.throws(() => f.select(), /PREVIEW_INSTALLED_RELEASE_INVALID/);
	const wrong = structuredClone(f.release);
	wrong.manifests["runtime-host"].images.customBase.repository =
		`${publishedPrefix}/platform-worker`;
	f.save(f.releaseFile, wrong);
	assert.throws(() => f.select(), /PREVIEW_INSTALLED_RELEASE_INVALID/);
});

test("preview configuration aliases cannot cross slots or substitute another lane", (t) => {
	const f = fixture(t, "p2");
	const role = join(f.root, ".secrets/p2/config/api/configuration.mjs");
	const sibling = join(f.root, ".secrets/p3/config/api/configuration.mjs");
	f.save(sibling, "foreign-slot");
	mkdirSync(dirname(role), { recursive: true });
	symlinkSync(sibling, role);
	assert.throws(
		() => f.select().imageConfigurationModule("api"),
		/DEPLOY_RELEASE_INVALID/,
	);
	rmSync(role);
	const alias = join(f.root, ".secrets/p2/config/api/shared.mjs");
	f.save(alias, "local-slot");
	symlinkSync("shared.mjs", role);
	assert.equal(f.select().imageConfigurationModule("api"), "local-slot");
	const foreignLane = join(f.root, "environments/p3/lane.json");
	f.save(foreignLane, f.lane);
	rmSync(f.laneFile);
	symlinkSync(foreignLane, f.laneFile);
	assert.throws(() => f.select(), /DEPLOY_RELEASE_INVALID/);
});

test("selected production configuration files and release directory cannot borrow another version", (t) => {
	const f = fixture(t);
	const secrets = join(f.root, ".secrets/prod");
	const directory = join(secrets, "release-config", source);
	const foreign = join(secrets, "release-config", "b".repeat(40));
	const role = join(secrets, "config/worker/configuration.mjs");
	const marker = "const image='@@IMAGE_CODEX_DIGEST@@';";
	const pins = { digests: { CODEX: digest("2") }, bindings: { worker: [] } };
	f.save(role, marker);
	f.save(join(foreign, "image-bindings.json"), pins);
	symlinkSync(foreign, directory, "dir");
	assert.throws(
		() => f.select().imageConfigurationDirectory(),
		/DEPLOY_RELEASE_INVALID/,
	);
	rmSync(directory);
	mkdirSync(directory);
	const binding = join(directory, "image-bindings.json");
	symlinkSync(join(foreign, "image-bindings.json"), binding);
	assert.throws(
		() => f.select().imageConfigurationModule("worker"),
		/DEPLOY_RELEASE_INVALID/,
	);
	rmSync(binding);
	f.save(join(directory, "local.json"), {
		...pins,
		digests: { CODEX: digest("1") },
	});
	symlinkSync("local.json", binding);
	assert.equal(
		f.select().imageConfigurationModule("worker"),
		marker.replace("@@IMAGE_CODEX_DIGEST@@", digest("1")),
	);
	rmSync(role);
	f.save(join(foreign, "configuration.mjs"), "foreign-version");
	symlinkSync(join(foreign, "configuration.mjs"), role);
	assert.throws(
		() => f.select().imageConfigurationModule("worker"),
		/DEPLOY_RELEASE_INVALID/,
	);
});

test("historical preview lane validates the shared pull path and scoped retention constraints", (t) => {
	const f = fixture(t, "p1");
	delete f.env.AGENT_INFRA_RELEASE_FILE;
	f.save(join(f.root, "releases/templates-amd64.json"), {
		...f.release.manifests["templates-amd64"],
		commitSha: f.lane.source.sha,
	});
	assert.equal(
		f.select({ allowLegacy: true }).environmentLane().images.pullPrefix,
		pullPrefix,
	);
	f.save(f.laneFile, {
		...f.lane,
		images: { ...f.lane.images, pullPrefix: `${pullPrefix}/preview/p3` },
	});
	assert.throws(
		() => f.select({ allowLegacy: true }),
		/PREVIEW_RENDER_REGISTRY_INVALID/,
	);
	const scoped = { ...f.lane, source: { ...f.lane.source, previewSlot: "p1" } };
	f.save(f.laneFile, scoped);
	assert.equal(
		f.select({ allowLegacy: true }).environmentLane().images.pullPrefix,
		f.lane.images.releasePullPrefix,
	);
	f.save(f.laneFile, {
		...scoped,
		images: { ...scoped.images, requiredRetainedTemplateBindings: [] },
	});
	assert.throws(
		() => f.select({ allowLegacy: true }),
		/PREVIEW_RENDER_REGISTRY_INVALID/,
	);
});

test("the configuration directory selection rejects a foreign slot even without a release directory", (t) => {
	const f = fixture(t, "p2");
	const sibling = join(f.root, ".secrets/p3");
	mkdirSync(sibling, { recursive: true });
	symlinkSync(sibling, join(f.root, ".secrets/p2"), "dir");
	assert.throws(
		() => f.select().imageConfigurationDirectory(),
		/DEPLOY_RELEASE_INVALID/,
	);
});

test("historical p1 shared Registry preserves its own repositories and retained bindings", (t) => {
	const f = fixture(t, "p1");
	delete f.env.AGENT_INFRA_RELEASE_FILE;
	f.save(join(f.root, "releases/templates-amd64.json"), {
		...f.release.manifests["templates-amd64"],
		commitSha: f.lane.source.sha,
	});
	const repositories = Object.values(images["templates-amd64"]).map(
		(name) => `mirror/${name}`,
	);
	const historical = {
		...f.lane,
		standardTemplateRegistry: { repositories },
		images: {
			...f.lane.images,
			retainedTemplateReleases: [{ commitSha: "b".repeat(40) }],
			requiredRetainedTemplateBindings: [
				{ templateId: "codex", imageDigest: digest("2") },
			],
		},
	};
	f.save(f.laneFile, historical);
	const selection = f.select({ allowLegacy: true });
	assert.deepEqual(selection.environmentLane(), historical);
	assert.equal(
		selection.releaseManifest("templates-amd64").commitSha,
		f.lane.source.sha,
	);
	selection.confirm();
	const withoutRegistry = { ...historical };
	delete withoutRegistry.standardTemplateRegistry;
	f.save(f.laneFile, withoutRegistry);
	assert.deepEqual(
		f.select({ allowLegacy: true }).environmentLane(),
		withoutRegistry,
	);
	f.save(f.laneFile, {
		...historical,
		standardTemplateRegistry: {
			repositories: Object.values(images["templates-amd64"]).map(
				(name) => `mirror/preview/p3/${name}`,
			),
		},
	});
	assert.throws(
		() => f.select({ allowLegacy: true }),
		/PREVIEW_RENDER_REGISTRY_INVALID/,
	);
});

test("a selected release directory cannot be replaced at the same path before the first role read", (t) => {
	const f = fixture(t);
	const secrets = join(f.root, ".secrets/prod");
	const directory = join(secrets, "release-config", source);
	const foreign = join(secrets, "release-config", "b".repeat(40));
	const role = join(secrets, "config/worker/configuration.mjs");
	const marker = "const digest='@@IMAGE_CODEX_DIGEST@@';";
	const pins = (value) => ({
		digests: { CODEX: digest(value) },
		bindings: { worker: [] },
	});
	f.save(role, marker);
	f.save(join(directory, "image-bindings.json"), pins("1"));
	f.save(join(foreign, "image-bindings.json"), pins("2"));

	const stable = f.select();
	assert.equal(stable.imageConfigurationDirectory(), directory);
	f.save(join(directory, "another-input.json"), {});
	stable.confirm();
	assert.equal(
		stable.imageConfigurationModule("worker"),
		marker.replace("@@IMAGE_CODEX_DIGEST@@", digest("1")),
	);

	const planned = f.select();
	assert.equal(planned.imageConfigurationDirectory(), directory);
	const parked = join(secrets, "release-config", "parked");
	renameSync(directory, parked);
	renameSync(foreign, directory);
	assert.throws(() => planned.confirm(), /DEPLOY_RELEASE_INPUT_CHANGED/);
	assert.throws(
		() => planned.imageConfigurationModule("worker"),
		/DEPLOY_RELEASE_INPUT_CHANGED/,
	);

	renameSync(directory, foreign);
	renameSync(parked, directory);
	const replacedByFile = f.select();
	assert.equal(replacedByFile.imageConfigurationDirectory(), directory);
	renameSync(directory, parked);
	f.save(directory, "a regular file");
	assert.throws(() => replacedByFile.confirm(), /DEPLOY_RELEASE_INPUT_CHANGED/);
});
