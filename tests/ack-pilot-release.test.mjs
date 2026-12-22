import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolvePilotRelease } from "../deploy/ack/pilot-release.ts";

const repository = { full_name: "AgoraIO-Extensions/agent-infra" };
const tag = "v1.2.3";
const sha = "a".repeat(40);
const main = "b".repeat(40);
const digest = (image) =>
	`sha256:${createHash("sha256").update(image).digest("hex")}`;

function publication() {
	const run = {
		id: 123,
		run_attempt: 2,
		head_sha: sha,
		head_branch: tag,
		event: "push",
		status: "completed",
		conclusion: "success",
		repository,
		head_repository: repository,
		path: ".github/workflows/publish-images.yml",
		display_title: `push | publish-images | ${tag} | ${sha}`,
	};
	const ref = {
		ref: `refs/tags/${tag}`,
		object: { type: "tag", sha: "c".repeat(40) },
	};
	const comparison = { status: "ahead" };
	const rows = (names) =>
		names.map((name) => ({
			commitSha: sha,
			reference: `ghcr.io/agoraio-extensions/agent-infra/${name}:${tag}`,
			digest: digest(`${name}-index`),
			indexDigest: digest(`${name}-index`),
			platformDigests: { "linux/amd64": digest(name) },
		}));
	const platform = rows([
		"web",
		"platform-api",
		"platform-worker",
		"enterprise-directory-sync",
	]);
	const templates = rows([
		"agent-runtime-host",
		"agent-runtime-codex",
		"agent-runtime-claude",
		"agent-runtime-opencode",
		"agent-runtime-pi",
		"custom-agent-base",
	]);
	const api = {
		json(path) {
			if (path === `git/ref/tags/${tag}`) return ref;
			if (path === `git/tags/${"c".repeat(40)}`)
				return { object: { type: "commit", sha } };
			if (path === `compare/${sha}...${main}`) return comparison;
			if (
				path ===
				`actions/workflows/publish-images.yml/runs?branch=${tag}&event=push&status=success&per_page=100`
			)
				return { workflow_runs: [run] };
			assert.fail(path);
		},
		read(id, name, file) {
			assert.equal(id, 123);
			const stem = file.replace(/\.jsonl$/, "");
			assert.equal(name, `${stem}-${sha}-2`);
			return (stem === "published-platform-indexes" ? platform : templates)
				.map((row) => JSON.stringify(row))
				.join("\n");
		},
	};
	return { api, run, ref, comparison, platform, templates };
}

test("pilot resolves an annotated or lightweight tag to the matching successful push and its amd64 manifests", () => {
	for (const annotated of [true, false]) {
		const { api, ref } = publication();
		if (!annotated) ref.object = { type: "commit", sha };
		const release = resolvePilotRelease(tag, main, api);
		assert.deepEqual(release.source, {
			repository: repository.full_name,
			sha,
			releaseRun: 123,
			attempt: 2,
		});
		assert.equal(release.version, tag);
		assert.equal(
			release.manifests["templates-amd64"].images.codex.digest,
			digest("agent-runtime-codex"),
		);
		assert.equal(
			release.manifests["runtime-host"].images.runtimeHost.digest,
			digest("agent-runtime-host"),
		);
		assert.equal(
			release.manifests["platform-amd64"].images.platformApi.digest,
			digest("platform-api"),
		);
	}
});

test("pilot cannot select a branch, unmerged source, another tag or run, or incomplete receipts", () => {
	for (const value of [
		"main",
		sha,
		"refs/tags/v1.2.3",
		"v1.0.0\nx=y",
		"v1.2.3;echo x",
		"v1.2.3\n",
	]) {
		assert.throws(
			() => resolvePilotRelease(value, main, publication().api),
			/PILOT_TAG_INVALID/,
		);
	}
	for (const change of [
		(f) => {
			f.comparison.status = "diverged";
		},
		(f) => {
			f.run.head_sha = main;
		},
		(f) => {
			f.run.event = "workflow_dispatch";
		},
		(f) => {
			f.run.path = ".github/workflows/other.yml";
		},
		(f) => {
			f.run.conclusion = "failure";
		},
		(f) => {
			f.run.head_repository = { full_name: "fork/repo" };
		},
		(f) => {
			f.run.head_branch = "v1.2.4";
		},
		(f) => {
			f.run.run_attempt = 0;
		},
		(f) => {
			f.templates[0].reference = f.templates[0].reference.replace(
				tag,
				"v1.2.4",
			);
		},
		(f) => {
			f.platform[0].commitSha = main;
		},
		(f) => {
			f.platform[0].platformDigests["linux/amd64"] = f.platform[0].indexDigest;
		},
		(f) => {
			f.platform.pop();
		},
		(f) => {
			f.api.read = () => undefined;
		},
	]) {
		const f = publication();
		change(f);
		assert.throws(() => resolvePilotRelease(tag, main, f.api));
	}
});

test("the pilot renderer checks nested workloads, hooks, sidecars, image lists and RuntimeHost against the release", async () => {
	const { checkPilotImages } = await import("../deploy/ack/pilot-images.ts");
	const release = resolvePilotRelease(tag, main, publication().api);
	const registry = "registry.example:5000/pilot";
	const image = (name) => `${registry}/${name}@${digest(name)}`;
	const manifest = `kind: CronJob
spec:
  jobTemplate:
    spec:
      template:
        spec:
          initContainers: [{name: init, image: "${image("postgres")}"}]
          containers:
            - name: platform-worker
              image: "${image("platform-worker")}"
              env:
                - {name: AGENT_INFRA_RUNTIME_IMAGE_REPOSITORY, value: "${registry}/agent-runtime-host"}
                - {name: AGENT_INFRA_RUNTIME_IMAGE_DIGEST, value: "${digest("agent-runtime-host")}"}
                - {name: PLATFORM_WORKER_SKILL_INIT_IMAGE, value: "${image("platform-worker")}"}
---
kind: ImageCache
spec:
  images: ["${image("agent-runtime-codex")}"]
---
kind: Pod
metadata:
  annotations: {helm.sh/hook: test}
spec:
  containers: [{name: smoke, image: "${image("platform-api")}"}]
`;
	checkPilotImages(manifest, release, registry);
	for (const invalid of [
		`${manifest}---\nkind: Namespace\nmetadata: {name: agent-infra}\n`,
		manifest.replace(image("postgres"), "postgres:16"),
		manifest.replace(image("platform-api"), "private.invalid/api:latest"),
		manifest.replace(image("platform-api"), image("unrelated")),
		manifest.replace(image("platform-api"), image("platform-worker")),
		manifest.replace(
			"annotations: {helm.sh/hook: test}",
			"namespace: agent-infra-pilot",
		),
		manifest.replace(
			image("platform-worker"),
			image("platform-worker").replace(registry, "wrong.invalid/registry"),
		),
		manifest.replace(image("agent-runtime-codex"), "codex:stable"),
		manifest.replace(digest("agent-runtime-host"), digest("old")),
		manifest.replace(
			image("platform-api"),
			image("platform-api").replace(digest("platform-api"), digest("old")),
		),
		manifest.replace(
			/PLATFORM_WORKER_SKILL_INIT_IMAGE, value: ".+"/,
			"PLATFORM_WORKER_SKILL_INIT_IMAGE, value: worker:main",
		),
		manifest.replace("AGENT_INFRA_RUNTIME_IMAGE_DIGEST", "MISSING"),
		manifest.replace("initContainers:", "containers:"),
		`${manifest}---\nkind: Pod\nspec: {ephemeralContainers: [{image: 'web'}]}`,
	]) {
		assert.throws(() => checkPilotImages(invalid, release, registry));
	}
});

test("Helm's executable post-renderer preserves exact YAML and never prints a rejected manifest", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pilot-renderer-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "release.json");
	writeFileSync(
		file,
		JSON.stringify(resolvePilotRelease(tag, main, publication().api)),
	);
	const prefix = "registry.example/pilot";
	const run = (input) =>
		spawnSync("deploy/ack/pilot-images.ts", [], {
			env: {
				PATH: process.env.PATH,
				AGENT_INFRA_RELEASE_FILE: file,
				PILOT_REGISTRY: prefix,
			},
			input,
			encoding: "utf8",
		});
	const manifest = `# preserve me\nkind: Pod\nspec:\n  containers: [{name: web, image: "${prefix}/web@${digest("web")}"}]\n`;
	const result = run(manifest);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout, manifest);
	const rejected = run(manifest.replace(`@${digest("web")}`, ":latest"));
	assert.equal(rejected.status, 1);
	assert.equal(rejected.stdout, "");
	assert.equal(rejected.stderr, "PILOT_IMAGE_CHECK_FAILED\n");
});
