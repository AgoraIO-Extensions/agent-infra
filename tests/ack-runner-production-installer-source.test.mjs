import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadProductionEvaluationInstaller } from "../deploy/ack/runners/production-installer-source.ts";

const workspace = fileURLToPath(new URL("..", import.meta.url));
const yamlPackage = dirname(
	createRequire(import.meta.url).resolve("yaml/package.json"),
);
const sourceFiles = [
	"production-evaluation-input.ts",
	"production-render-values.ts",
	"production-configuration.ts",
	"production-image-markers.ts",
	"production-workload-adoption.ts",
	"ordinary-manifest-revision.ts",
];
const invalid = { message: "DEPLOY_EVALUATION_INSTALLER_SOURCE_INVALID" };

function git(root, ...args) {
	return execFileSync(
		"git",
		[
			"-C",
			root,
			"-c",
			"user.name=Synthetic",
			"-c",
			"user.email=fixture@example.invalid",
			"-c",
			"commit.gpgsign=false",
			"-c",
			"core.hooksPath=/dev/null",
			...args,
		],
		{ stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" },
	).trim();
}
function commit(root) {
	git(root, "init", "-q");
	git(root, "add", ".");
	git(root, "commit", "-qm", "synthetic");
	const sha = git(root, "rev-parse", "HEAD");
	git(root, "update-ref", "refs/remotes/origin/main", sha);
	return sha;
}
function fixture(t) {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "runner-installer-source-")),
	);
	t.after(() => rmSync(root, { force: true, recursive: true }));
	const tools = join(root, "tools");
	const ack = join(tools, "deploy/ack");
	const chart = join(ack, "chart");
	mkdirSync(ack, { recursive: true });
	cpSync(join(workspace, "deploy/ack/chart"), chart, { recursive: true });
	for (const file of sourceFiles)
		cpSync(join(workspace, "deploy/ack", file), join(ack, file));
	writeFileSync(join(tools, ".gitignore"), "node_modules/\n");
	cpSync(join(workspace, "package.json"), join(tools, "package.json"));
	const sha = commit(tools);
	const yaml = join(tools, "node_modules/yaml");
	cpSync(yamlPackage, yaml, { recursive: true });
	const work = join(root, "work");
	mkdirSync(work, { mode: 0o700 });
	const env = {
		AGENT_INFRA_CHART_DIR: chart,
		AGENT_INFRA_PRODUCTION_EXECUTOR_SHA: sha,
		AGENT_INFRA_EVALUATION_RENDERER_MODULE: join(ack, sourceFiles[0]),
	};
	return { root, tools, yaml, work, ack, chart, env };
}

test("loads the actual frozen renderer and optionally both selected workload entry points", async (t) => {
	for (const adoption of [false, true]) {
		const h = fixture(t);
		const loaded = await loadProductionEvaluationInstaller(h.work, {
			workloadAdoption: adoption,
			env: h.env,
		});
		assert.equal(loaded.sourceRoot, h.tools);
		assert.equal(loaded.installer.chart, join(h.work, "chart"));
		assert.deepEqual(Object.keys(loaded.installer).sort(), [
			"chart",
			"renderSelectedValues",
			"requireUnchanged",
		]);
		assert.deepEqual(
			loaded.workload && Object.keys(loaded.workload).sort(),
			adoption
				? [
						"prepareSelectedProductionWorkloadAdoption",
						"renderSelectedProductionWorkloadCandidate",
					]
				: undefined,
		);
		loaded.installer.requireUnchanged();
		for (const file of sourceFiles.slice(0, adoption ? 6 : 4)) {
			assert.deepEqual(
				readFileSync(join(h.work, file)),
				readFileSync(join(h.ack, file)),
			);
			assert.equal(statSync(join(h.work, file)).mode & 0o777, 0o400);
		}
		for (const file of sourceFiles.slice(4))
			assert.equal(existsSync(join(h.work, file)), adoption);
		assert.deepEqual(
			readFileSync(join(h.work, "chart/Chart.yaml")),
			readFileSync(join(h.chart, "Chart.yaml")),
		);
		assert.deepEqual(
			readFileSync(join(h.work, "yaml/package.json")),
			readFileSync(join(h.yaml, "package.json")),
		);
		assert.equal(
			realpathSync(join(h.work, "yaml")),
			join(h.work, "node_modules/yaml"),
		);
	}
});

test("keeps the selected App independent and rejects missing approved release data before any legacy script", async (t) => {
	const h = fixture(t);
	const deployment = join(h.root, "deployment");
	const legacy = join(deployment, "scripts/render-values.mjs");
	const mark = join(h.root, "legacy-ran");
	mkdirSync(dirname(legacy), { recursive: true });
	writeFileSync(
		legacy,
		`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(mark)}, "ran");`,
	);
	const without = await loadProductionEvaluationInstaller(h.work, {
		env: h.env,
	});
	await assert.rejects(
		without.installer.renderSelectedValues(deployment, { environment: "prod" }),
		{ message: "DEPLOY_EVALUATION_INSTALLER_APP_SOURCE_INVALID" },
	);
	assert.equal(existsSync(mark), false);
	const selected = join(h.root, "business-app");
	mkdirSync(selected);
	writeFileSync(
		join(selected, "README.md"),
		"synthetic App distinct from tools",
	);
	const source = commit(selected);
	assert.notEqual(source, h.env.AGENT_INFRA_PRODUCTION_EXECUTOR_SHA);
	const publishedPrefix = "published.fixture.invalid/platform";
	const pullPrefix = "pull.fixture.invalid/platform";
	const image = (name) => ({
		repository: publishedPrefix + "/" + name,
		digest: "sha256:" + "1".repeat(64),
	});
	const manifest = (images) => ({
		schemaVersion: 1,
		commitSha: source,
		platform: "linux/amd64",
		images,
	});
	const releaseValue = {
		source: {
			repository: "AgoraIO-Extensions/agent-infra",
			sha: source,
			releaseRun: 1,
			attempt: 1,
		},
		manifests: {
			"platform-amd64": manifest({
				web: image("web"),
				platformApi: image("platform-api"),
				platformWorker: image("platform-worker"),
				enterpriseDirectorySync: image("enterprise-directory-sync"),
			}),
			"runtime-host": manifest({ runtimeHost: image("agent-runtime-host") }),
			"templates-amd64": manifest(
				Object.fromEntries(
					["codex", "claude", "opencode", "pi"].map((id) => [
						id,
						image("agent-runtime-" + id),
					]),
				),
			),
		},
	};
	const release = join(h.root, "release.json");
	writeFileSync(release, JSON.stringify(releaseValue));
	for (const [name, value] of Object.entries({
		"values-prod.yaml": {},
		"values-generic-chart-prod.yaml": {},
		"environments/prod/lane.json": {
			namespace: "agent-infra",
			cluster: { kubeSystemUid: "synthetic" },
			images: { pullPrefix, pullSecret: "synthetic-pull" },
		},
		".secrets/prod/secrets.json": { items: {} },
		".secrets/prod/material/installation.json": {
			installationId: "synthetic-installation",
		},
	})) {
		const path = join(deployment, name);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify(value));
	}
	const work = join(h.root, "selected-work");
	mkdirSync(work, { mode: 0o700 });
	const loaded = await loadProductionEvaluationInstaller(work, {
		workloadAdoption: true,
		env: {
			...h.env,
			AGENT_INFRA_SOURCE_WORKTREE: selected,
			AGENT_INFRA_RELEASE_FILE: release,
		},
	});
	loaded.installer.requireUnchanged();
	const values = await loaded.installer.renderSelectedValues(deployment, {
		environment: "prod",
		publishedPrefix,
	});
	assert.deepEqual(JSON.parse(values.json).deploymentRelease, releaseValue);
	assert.match(
		JSON.parse(values.json).images.worker,
		/^pull\.fixture\.invalid\/platform\/platform-worker@sha256:/u,
	);

	const bin = join(h.root, "bin");
	mkdirSync(bin);
	const expected = {
		kind: "Deployment",
		metadata: { name: "agent-infra-worker", namespace: "agent-infra" },
	};
	writeFileSync(
		join(bin, "helm"),
		`#!/bin/sh
test "$1" = template && test "$2" = agent-infra || exit 1
test "$3" = '${loaded.installer.chart}' || exit 1
/bin/cat > /dev/null
printf '%s\\n' '${JSON.stringify(expected)}'
`,
		{ mode: 0o700 },
	);
	const originalPath = process.env.PATH;
	t.after(() => {
		process.env.PATH = originalPath;
	});
	process.env.PATH = bin + ":" + originalPath;
	const selection = {
		app: deployment,
		work,
		serverVersion: "v1.36.0",
		kubeconfig: join(h.root, "unused-kubeconfig"),
		namespaceUid: "synthetic",
		selection: { publishedPrefix },
	};
	const cache =
		await loaded.workload.renderSelectedProductionWorkloadCandidate(selection);
	const adoption =
		await loaded.workload.prepareSelectedProductionWorkloadAdoption(selection);
	assert.deepEqual(cache.objects, [expected]);
	assert.deepEqual(adoption.objects, [expected]);
	cache.requireUnchanged();
	adoption.requireUnchanged();
	writeFileSync(
		release,
		JSON.stringify({
			source: {
				repository: "AgoraIO-Extensions/agent-infra",
				sha: "2".repeat(40),
			},
		}),
	);
	assert.throws(() => loaded.installer.requireUnchanged(), {
		message: "DEPLOY_EVALUATION_INSTALLER_APP_SOURCE_INVALID",
	});
	assert.equal(existsSync(mark), false);
});

test("preserves approval, clean checkout, source path and no-overwrite refusals before staging", async (t) => {
	for (const mode of [
		"sha",
		"outside",
		"renderer",
		"broad",
		"existing",
		"existing-adoption",
		"existing-manifest",
		"not-main",
		"dirty",
		"outside-yaml",
		"yaml-version",
		"linked-entry",
		"linked-work",
		"dirty-ignored-chart",
	]) {
		await t.test(mode, async (t) => {
			const h = fixture(t);
			let work = h.work;
			if (mode === "sha")
				h.env.AGENT_INFRA_PRODUCTION_EXECUTOR_SHA = "1".repeat(40);
			if (mode === "outside") h.env.AGENT_INFRA_CHART_DIR = h.ack;
			if (mode === "renderer")
				h.env.AGENT_INFRA_EVALUATION_RENDERER_MODULE = join(h.root, "other.ts");
			if (mode === "broad") chmodSync(work, 0o755);
			if (mode === "not-main")
				git(h.tools, "update-ref", "-d", "refs/remotes/origin/main");
			if (mode === "dirty")
				writeFileSync(join(h.tools, "untracked"), "synthetic");
			if (mode === "outside-yaml") {
				const outside = join(h.root, "outside-yaml");
				renameSync(h.yaml, outside);
				symlinkSync(outside, h.yaml, "dir");
			}
			if (mode === "yaml-version") {
				const manifest = join(h.yaml, "package.json");
				const value = JSON.parse(readFileSync(manifest));
				writeFileSync(manifest, JSON.stringify({ ...value, version: "0.0.0" }));
			}
			if (mode === "linked-entry") {
				const entry = join(h.ack, sourceFiles[0]);
				const replacement = join(h.root, "renderer.ts");
				renameSync(entry, replacement);
				symlinkSync(replacement, entry);
			}
			if (mode === "linked-work") {
				work = join(h.root, "linked-work");
				symlinkSync(h.work, work, "dir");
			}
			if (mode === "dirty-ignored-chart") {
				const ignored = join(h.chart, "node_modules");
				mkdirSync(ignored);
				writeFileSync(join(ignored, "fixture.yaml"), "synthetic");
			}
			const owned = {
				existing: sourceFiles[0],
				"existing-adoption": sourceFiles[4],
				"existing-manifest": sourceFiles[5],
			}[mode];
			if (owned) writeFileSync(join(work, owned), "preserved");
			await assert.rejects(
				loadProductionEvaluationInstaller(work, {
					workloadAdoption: true,
					env: h.env,
				}),
				invalid,
			);
			if (owned)
				assert.equal(readFileSync(join(work, owned), "utf8"), "preserved");
			assert.equal(existsSync(join(work, "chart")), false);
		});
	}
});

test("checks chart, fixed workload files and YAML on both sides after loading", async (t) => {
	for (const scope of [
		"source-chart",
		"copied-chart",
		"source-workload",
		"copied-workload",
		"source-yaml",
		"copied-yaml",
	]) {
		await t.test(scope, async (t) => {
			const h = fixture(t);
			const loaded = await loadProductionEvaluationInstaller(h.work, {
				workloadAdoption: true,
				env: h.env,
			});
			const target = {
				"source-chart": join(h.chart, "Chart.yaml"),
				"copied-chart": join(h.work, "chart/Chart.yaml"),
				"source-workload": join(h.ack, sourceFiles[4]),
				"copied-workload": join(h.work, sourceFiles[4]),
				"source-yaml": join(h.yaml, "package.json"),
				"copied-yaml": join(h.work, "yaml/package.json"),
			}[scope];
			chmodSync(target, 0o600);
			writeFileSync(target, "synthetic drift");
			assert.throws(() => loaded.installer.requireUnchanged(), invalid);
			await assert.rejects(
				loaded.workload.renderSelectedProductionWorkloadCandidate({}),
				invalid,
			);
			await assert.rejects(
				loaded.workload.prepareSelectedProductionWorkloadAdoption({}),
				invalid,
			);
		});
	}
});

test("the companion mount reader is selected only for manual cache planning", async (t) => {
	const h = fixture(t);
	const { installer } = await loadProductionEvaluationInstaller(h.work, {
		cachePlan: true,
		env: h.env,
	});
	assert.equal(Object.hasOwn(installer, "renderValues"), false);
	const data = {
		"configuration.mjs": "YQ==",
		"template-publication.mjs": "Yg==",
	};
	const namespace = "agent-infra";
	const secret = {
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		immutable: true,
		metadata: { name: "worker-files", namespace },
		data,
	};
	const worker = {
		spec: {
			template: {
				spec: {
					containers: [
						{
							volumeMounts: [
								{
									name: "worker-configuration",
									subPath: "template-publication.mjs",
								},
							],
						},
					],
					volumes: [
						{
							name: "worker-configuration",
							secret: { secretName: "worker-files" },
						},
					],
				},
			},
		},
	};
	assert.deepEqual(
		installer.cachePlanWorkerConfiguration([secret], worker, namespace),
		data,
	);
	assert.throws(
		() => installer.cachePlanWorkerConfiguration([], worker, namespace),
		{
			message: "CACHE_WORKER_CONFIGURATION_CHANGED",
		},
	);
	chmodSync(join(h.work, "chart/Chart.yaml"), 0o600);
	writeFileSync(join(h.work, "chart/Chart.yaml"), "synthetic drift");
	assert.throws(
		() => installer.cachePlanWorkerConfiguration([secret], worker, namespace),
		invalid,
	);
});
