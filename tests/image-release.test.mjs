import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	access,
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { validateRuntimeProbe } from "../deploy/release/runtime-probe.mjs";
import { writeOciArchive } from "./support/oci-archive.mjs";

const repositoryRoot = resolve(import.meta.dirname, "..");
const builder = resolve(repositoryRoot, "deploy/release/build-images.mjs");
const commitSha = "1".repeat(40);

async function executable(path, source) {
	await writeFile(path, `#!/usr/bin/env node\n${source}`);
	await chmod(path, 0o755);
}

async function fakes(directory) {
	const git = join(directory, "git.mjs");
	const docker = join(directory, "docker.mjs");
	await executable(
		join(directory, "nginx"),
		`if (JSON.stringify(process.argv.slice(2)) !== '["-t"]') process.exit(94);`,
	);
	await executable(
		git,
		`import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "ls-tree" && process.env.FAKE_GIT_TREE_RECORD) {
  process.stdout.write(process.env.FAKE_GIT_TREE_RECORD + "\0");
  process.exit(0);
}
if (args[0] === "show" && args[1]?.includes(":packages/agent-runtime/src/codex-release.json")) {
  const result = spawnSync("git", ["show", "HEAD:packages/agent-runtime/src/codex-release.json"], { cwd: process.cwd(), stdio: "inherit" });
  process.exit(result.status ?? 1);
}
if (args[0] === "ls-tree" || args[0] === "archive") {
  const result = spawnSync("git", args.map((arg) => arg === "${commitSha}" ? "HEAD" : arg), { cwd: process.cwd(), stdio: "inherit" });
  process.exit(result.status ?? 1);
}
if (args[0] === "status") {
  if (existsSync(process.env.FAKE_GIT_DRIFT_MARKER)) console.log(" M source");
  process.exit(0);
}
if (args[0] === "rev-parse") console.log(args[1]?.endsWith("^{tree}") ? "2".repeat(40) : "${commitSha}");
else if (args[0] === "show") console.log("1700000000");
else process.exit(1);`,
	);
	await executable(
		docker,
		`import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const log = process.env.FAKE_DOCKER_LOG;
writeFileSync(log, JSON.stringify(args) + "\\n", { flag: "a" });
if (args[0] === "buildx" && args[1] === "build") {
  const context = args.at(-1);
  if (process.env.FAKE_FORBIDDEN_CONTEXT_PATH && existsSync(join(context, process.env.FAKE_FORBIDDEN_CONTEXT_PATH))) process.exit(91);
  for (const path of JSON.parse(process.env.FAKE_REQUIRED_CONTEXT_PATHS ?? "[]")) {
    if (!existsSync(join(context, path))) process.exit(92);
  }
  if (!existsSync(args[args.indexOf("--file") + 1])) process.exit(93);
  if (process.env.FAKE_BUILD_FAILURE_STDERR) { console.error(process.env.FAKE_BUILD_FAILURE_STDERR); process.exit(96); }
  const metadata = args[args.indexOf("--metadata-file") + 1];
  const tag = args[args.indexOf("--tag") + 1];
  const statePath = process.env.FAKE_DOCKER_STATE;
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state[tag] = (state[tag] ?? 0) + 1;
  writeFileSync(statePath, JSON.stringify(state));
  if (process.env.FAKE_GIT_DRIFT && Object.values(state).reduce((sum, count) => sum + count, 0) === 1) writeFileSync(process.env.FAKE_GIT_DRIFT_MARKER, "drift");
  const drift = process.env.FAKE_DOCKER_DRIFT && tag.includes(process.env.FAKE_DOCKER_DRIFT) && state[tag] === 2;
  if (process.env.FAKE_OCI_ARCHIVE_DIR) {
    const output = args[args.indexOf("--output") + 1];
    copyFileSync(join(process.env.FAKE_OCI_ARCHIVE_DIR, (drift ? "2" : "1") + ".tar"), /dest=([^,]+)/.exec(output)[1]);
  }
  const digest = createHash("sha256").update(tag + (drift ? ":drift" : ":stable")).digest("hex");
  writeFileSync(metadata, JSON.stringify({ "containerimage.digest": "sha256:" + digest }));
  process.exit(0);
}
if (args[0] === "image" && args[1] === "inspect") {
  if (args.some((arg) => arg.includes(".Config.Labels")) && args.some((arg) => arg.includes("runtime.manifest"))) {
    const browser = process.env.STANDARD_BROWSER_DECLARATION ? JSON.parse(process.env.STANDARD_BROWSER_DECLARATION) : undefined;
    console.log(JSON.stringify({ schemaVersion: 1, interactionMode: "platform-adapter", protocol: "acp", service: { port: 3003 }, health: { path: "/healthz" }, capabilities: { modelSelection: true, attachments: true, resultFiles: true, connection: false, supplementaryInstruction: false, ...(browser ? { browser } : {}) } }));
    process.exit(0);
  }
  if (args.includes("{{json .}}")) {
    const template = /\\/agent-runtime-(codex|claude|opencode|pi):/.exec(args.at(-1))?.[1];
    const labels = { "org.opencontainers.image.revision": process.env.FAKE_RUNTIME_SOURCE_SHA ?? "${commitSha}", "io.agora.agent.runtime.manifest": JSON.stringify({ schemaVersion: 1, interactionMode: "platform-adapter", protocol: "acp", service: { port: 3003 }, health: { path: "/healthz" }, capabilities: { modelSelection: true, attachments: true, resultFiles: true, connection: false, supplementaryInstruction: template === "codex" } }) };
    if (template) labels["io.agora.agent.standard-template"] = template;
    const inspection = { Id: "sha256:" + "a".repeat(64), Architecture: process.env.PLATFORM.split("/")[1], Os: "linux", Config: { Labels: labels } };
    if (!process.env.FAKE_RUNTIME_DIGEST_MISSING) inspection.Descriptor = { digest: "sha256:" + createHash("sha256").update(args.at(-1) + ":stable").digest("hex") };
    console.log(JSON.stringify(inspection));
    process.exit(0);
  }
  console.log(args.at(-1).includes("/web:") ? "nginx" : "node");
  process.exit(0);
}
if (args[0] === "load" && args[1] === "--input") process.exit(0);
if (args[0] === "push") {
  if (process.env.FAKE_PUSH_FAILURE_IMAGE && args[1]?.includes(process.env.FAKE_PUSH_FAILURE_IMAGE)) {
    console.error(process.env.FAKE_PUSH_SENTINEL ?? "synthetic-push-error");
    process.exit(1);
  }
  process.exit(0);
}
if (args[0] === "manifest" && args[1] === "inspect") {
  const digest = process.env.FAKE_REMOTE_DIGEST ?? "sha256:" + createHash("sha256").update(args.at(-1) + ":stable").digest("hex");
  console.log(JSON.stringify({ Descriptor: { digest } }));
  process.exit(0);
}
if (args[0] === "exec" && args[1] === "d".repeat(64)) {
  if (!["--peer-workspace", "--verify-peer-workspace"].includes(args.at(-1))) process.exit(1);
  console.log(JSON.stringify({status:"passed",check:"peer-workspace"}));
  process.exit(0);
}
if (args[0] === "rm" && args[1] === "--force" && args[2] === "d".repeat(64)) process.exit(0);
if (args[0] === "run") {
  const web = args.findIndex((arg) => arg.includes("/web:"));
  if (web >= 0 && !args.includes("--entrypoint")) {
    const entrypoint = readFileSync(join(process.cwd(), "apps/web/ack-web-entrypoint.sh"), "utf8");
    const exec = entrypoint.split("\\n").find((line) => line.startsWith("exec "));
    if (!exec) process.exit(95);
    const result = spawnSync("/bin/sh", ["-c", exec, "web-image", ...args.slice(web + 1)], {
      env: { ...process.env, PATH: ${JSON.stringify(directory)} + ":" + process.env.PATH },
      stdio: "inherit",
    });
    process.exit(result.status ?? 1);
  }
  if (args.includes("/probe/runtime-image-probe.mjs")) {
    if (args.includes("--peer-hold")) { console.log("d".repeat(64)); process.exit(0); }
    if (process.env.FAKE_RUNTIME_PROBE_FAIL) { console.error(process.env.FAKE_RUNTIME_PROBE_STDERR ?? "synthetic-credential-do-not-log"); process.exit(42); }
    const context = args.find((arg) => arg.endsWith("dst=/probe/runtime-image-probe.mjs,readonly")).split("src=")[1].split(",dst=")[0].slice(0, -"tests/runtime-image-probe.mjs".length);
    if (args.includes("--file-bridge-origin")) {
      const { syntheticFileBridgeResult } = await import(${JSON.stringify(pathToFileURL(resolve(repositoryRoot, "tests/support/runtime-file-bridge-evidence.mjs")).href)});
      const driver = args[args.indexOf("--file-bridge-origin") + 1];
      console.log(JSON.stringify(syntheticFileBridgeResult(driver, { architecture: process.env.PLATFORM.split("/")[1], releaseBytes: readFileSync(join(context, "packages/agent-runtime/src/codex-release.json")) })));
    } else if (args.includes("--provenance-rejection")) console.log(JSON.stringify({ status: "passed", check: "provenance-fail-closed" }));
    else {
      const bytes = readFileSync(join(context, "packages/agent-runtime/src/codex-release.json"));
      const release = JSON.parse(bytes);
      const architecture = process.env.PLATFORM.split("/")[1];
      const artifact = release.artifacts[architecture];
      const evidence = { schemaVersion: 2, status: "passed", capability: "official-model-only", containerBoundaryTools: {environment:"docker", mode:"container-boundary", policy:"workspace-write", status:"passed"}, codexVersion: release.provenance.codexVersion, installation: { platform: "linux", architecture, releaseSha256: "sha256:" + createHash("sha256").update(bytes).digest("hex"), archiveSha256: artifact.archiveSha256, executableSha256: artifact.executableSha256 }, configurationSchemaVersion: 2, configVersion: "synthetic-active-v2", processAccess: Object.fromEntries(["shell", "code-mode"].map((kind) => [kind, { hostCredentialAccess: "denied", syntheticEnvironmentCanaryMatched: true, syntheticPipeCanaryMatched: true, modelLoopbackEnvironmentPermission: "permitted", driverPipeLinkAccess: "permitted" }])), checks: ["configuration-fail-closed", "native-active-default-model", "native-execution-selection", "submit-idempotency", "selection-conflict", "grant-and-agent-binding", "persistent-runtime-restart", "http-failures-redacted", "stream-failures-redacted", "cancellation-aborts-upstream", "host-protected-open-denied", "native-shell-sandboxed-within-conversation", "native-code-mode-sandboxed-within-conversation", "native-apply-patch-no-outside-effects", "recursive-native-storage-redacted", "personal-configuration-isolated"] };
      if (process.env.FAKE_RUNTIME_TOOL_NAMESPACE_STDERR) {
        const { workspaceWriteQualification } = await import(${JSON.stringify(pathToFileURL(resolve(repositoryRoot, "tests/runtime-image-probe.mjs")).href)});
        const qualification = workspaceWriteQualification(
          { status: 1, stderr: process.env.FAKE_RUNTIME_TOOL_NAMESPACE_STDERR },
          "synthetic-provider-workspace-write-ready",
        );
        if (qualification !== "namespace-denied") process.exit(1);
        evidence.containerBoundaryTools = { environment: "docker", mode: "container-boundary", policy: "workspace-write", status: "unavailable", reason: qualification };
        evidence.processAccess = null;
        evidence.checks = evidence.checks.filter((name) => !name.startsWith("native-shell-") && !name.startsWith("native-code-mode-") && !name.startsWith("native-apply-patch-"));
      }
      console.log(JSON.stringify(evidence));
    }
    process.exit(0);
  }
  if (args.includes("--entrypoint")) console.log(process.env.FAKE_RUNTIME_UID ?? "1000");
  process.exit(0);
}
process.exit(1);`,
	);
	return { docker, git };
}

function build(
	manifestPath,
	directory,
	environment = {},
	repositoryPrefix = "registry.example/agent-infra",
	options = [],
) {
	const childEnvironment = {
		...process.env,
		GITHUB_JOB: "",
		GITHUB_RUN_ID: "",
		GITHUB_RUN_ATTEMPT: "",
		DOCKER_BIN: join(directory, "docker.mjs"),
		FAKE_DOCKER_LOG: join(directory, "docker.log"),
		FAKE_DOCKER_STATE: join(directory, "docker-state.json"),
		FAKE_GIT_DRIFT_MARKER: join(directory, "git-drift"),
		GIT_BIN: join(directory, "git.mjs"),
		PLATFORM: "linux/amd64",
		...environment,
	};
	delete childEnvironment.IMAGE_REPOSITORY_PREFIX;
	if (repositoryPrefix !== null) {
		childEnvironment.IMAGE_REPOSITORY_PREFIX = repositoryPrefix;
	}
	return spawnSync(process.execPath, [builder, manifestPath, ...options], {
		cwd: repositoryRoot,
		encoding: "utf8",
		env: childEnvironment,
	});
}

test("image build validates reproducibility and read-only non-root execution", async () => {
	assert.match(
		await readFile(
			join(repositoryRoot, "apps/enterprise-directory-sync/Dockerfile"),
			"utf8",
		),
		/LABEL org\.opencontainers\.image\.source="https:\/\/github\.com\/AgoraIO-Extensions\/agent-infra"/,
		"Directory image must identify its source repository for GHCR package linking",
	);
	for (const dockerfile of [
		"apps/agent-runtime-host/Dockerfile",
		"deploy/images/custom-agent-base/Dockerfile",
	]) {
		assert.match(
			await readFile(join(repositoryRoot, dockerfile), "utf8"),
			/LABEL org\.opencontainers\.image\.source="https:\/\/github\.com\/AgoraIO-Extensions\/agent-infra"/,
			`${dockerfile} must identify its source repository for GHCR package linking`,
		);
	}
	const directory = await mkdtemp(join(tmpdir(), "agent-infra-images-"));
	const ignoredContextPath = resolve(
		repositoryRoot,
		`.agent-infra-build-input-${process.pid}.local`,
	);
	try {
		await fakes(directory);
		await writeFile(join(directory, "docker-state.json"), "{}");
		await writeFile(ignoredContextPath, "must not enter Docker context\n");
		const manifestPath = join(directory, "images.json");
		const result = build(manifestPath, directory, {
			FAKE_FORBIDDEN_CONTEXT_PATH: ignoredContextPath.split("/").at(-1),
			FAKE_REQUIRED_CONTEXT_PATHS: JSON.stringify([
				"package.json",
				"pnpm-lock.yaml",
				"apps/web/Dockerfile",
				"apps/platform-api/Dockerfile",
				"apps/platform-worker/Dockerfile",
				"apps/enterprise-directory-sync/Dockerfile",
				"apps/agents-anywhere-adapter/Dockerfile",
				"apps/agent-runtime-host/Dockerfile",
			]),
		});
		assert.equal(result.status, 0, result.stderr);

		const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
		assert.equal(manifest.schemaVersion, 1);
		assert.equal(manifest.commitSha, commitSha);
		assert.equal(manifest.platform, "linux/amd64");
		assert.deepEqual(Object.keys(manifest.images), [
			"web",
			"platformApi",
			"platformWorker",
			"enterpriseDirectorySync",
			"agentsAnywhereAdapter",
			"runtimeHost",
		]);
		for (const image of Object.values(manifest.images)) {
			assert.equal(
				image.digest,
				`sha256:${createHash("sha256")
					.update(`${image.repository}:${commitSha}-linux-amd64:stable`)
					.digest("hex")}`,
			);
		}

		const calls = (await readFile(join(directory, "docker.log"), "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const builds = calls.filter(
			(args) => args[0] === "buildx" && args[1] === "build",
		);
		assert.equal(builds.length, 12);
		const contexts = new Set(builds.map((args) => args.at(-1)));
		assert.equal(contexts.size, 1);
		assert.notEqual(resolve([...contexts][0]), repositoryRoot);
		for (const args of builds) {
			assert.ok(args.includes("--no-cache"));
			const buildArgs = args.flatMap((argument, index) =>
				argument === "--build-arg" ? [args[index + 1]] : [],
			);
			assert.ok(buildArgs.includes("SOURCE_DATE_EPOCH=0"));
			assert.ok(!buildArgs.includes("SOURCE_DATE_EPOCH=1700000000"));
			if (args[args.indexOf("--file") + 1].endsWith("apps/web/Dockerfile")) {
				assert.ok(
					buildArgs.includes("VITE_PLATFORM_LOGIN_URL=/auth/oidc/login"),
				);
				assert.ok(buildArgs.includes("VITE_PLATFORM_LOGOUT_URL=/auth/logout"));
			}
			if (
				args.some((arg) =>
					[
						"apps/agent-runtime-host/Dockerfile",
						"apps/platform-api/Dockerfile",
					].some((path) => arg.endsWith(path)),
				)
			)
				assert.ok(buildArgs.includes(`SOURCE_COMMIT=${commitSha}`));
			assert.ok(args.includes("--provenance=false"));
			assert.ok(args.includes("--sbom=false"));
			assert.match(
				args[args.indexOf("--output") + 1],
				/^type=oci,dest=.+,rewrite-timestamp=true$/,
			);
		}
		const firstMetadata = builds[0][builds[0].indexOf("--metadata-file") + 1];
		await assert.rejects(access(resolve(firstMetadata, "..")));
		await assert.rejects(access([...contexts][0]));
		assert.equal(
			calls.filter((args) => args[0] === "load" && args[1] === "--input")
				.length,
			12,
		);
		const pushes = calls.filter((args) => args[0] === "push");
		const readbacks = calls.filter(
			(args) => args[0] === "manifest" && args[1] === "inspect",
		);
		assert.equal(pushes.length, 6);
		assert.equal(readbacks.length, 6);
		assert.ok(
			calls.indexOf(pushes[0]) >
				calls.findLastIndex(
					(args) => args[0] === "buildx" && args[1] === "build",
				),
			"publication must start only after every reproducibility build passes",
		);
		const probes = calls.filter((args) => {
			if (
				args[0] !== "run" ||
				args.includes("/probe/runtime-image-probe.mjs") ||
				args.includes("-u")
			)
				return false;
			const entrypointIndex = args.indexOf("--entrypoint");
			return entrypointIndex < 0 || args[entrypointIndex + 1] !== "id";
		});
		const nativeProbes = calls.filter(
			(args) =>
				args[0] === "run" && args.includes("/probe/runtime-image-probe.mjs"),
		);
		// The shared image also provisions an independent peer for the Codex probe.
		assert.equal(nativeProbes.length, 7);
		assert.equal(
			nativeProbes.filter((args) => args.includes("--peer-hold")).length,
			1,
		);
		assert.deepEqual(
			nativeProbes
				.filter((args) => args.includes("--file-bridge-origin"))
				.map((args) => args[args.indexOf("--file-bridge-origin") + 1]),
			["codex", "claude", "acp", "pi"],
		);
		for (const args of nativeProbes) {
			assert.ok(
				args.some((arg) =>
					arg.endsWith(
						"dst=/probe/support/runtime-probe-diagnostics.mjs,readonly",
					),
				),
			);
			assert.ok(args.includes("--network=none"));
			assert.ok(args.includes("--read-only"));
			assert.ok(args.includes(`sha256:${"a".repeat(64)}`));
		}
		const runtimeEvidence = JSON.parse(
			await readFile(`${manifestPath}.runtime-probe.json`, "utf8"),
		);
		assert.equal(runtimeEvidence.commitSha, commitSha);
		assert.equal(runtimeEvidence.sourceDirty, false);
		assert.equal(runtimeEvidence.sourceTree, "2".repeat(40));
		assert.equal(runtimeEvidence.probe.installation.architecture, "amd64");
		assert.equal(runtimeEvidence.imageId, `sha256:${"a".repeat(64)}`);
		assert.equal("imageConfigDigest" in runtimeEvidence, false);
		assert.equal(
			runtimeEvidence.imageDigest,
			manifest.images.runtimeHost.digest,
		);
		const userProbes = calls.filter(
			(args) =>
				args[0] === "run" && args[args.indexOf("--entrypoint") + 1] === "id",
		);
		assert.equal(probes.length, 6);
		assert.equal(userProbes.length, 5);
		for (const args of userProbes) {
			assert.ok(args.includes("--read-only"));
			assert.deepEqual(args.slice(args.indexOf("--entrypoint")), [
				"--entrypoint",
				"id",
				args.at(-2),
				"-u",
			]);
		}
		for (const args of probes) {
			assert.ok(args.includes("--read-only"));
			const referenceIndex = args.findIndex((argument) =>
				argument.startsWith("registry.example/agent-infra/"),
			);
			assert.ok(referenceIndex > args.indexOf("--read-only"));
			if (args[referenceIndex].includes("/web:")) {
				assert.deepEqual(args.slice(referenceIndex + 1), ["nginx", "-t"]);
				assert.equal(
					args[args.indexOf("--add-host") + 1],
					"agent-infra-api:127.0.0.1",
				);
			} else if (args[referenceIndex].includes("/agents-anywhere-adapter:")) {
				assert.equal(args[referenceIndex + 1], "--input-type=module");
				assert.match(args.at(-1), /dist\/index\.mjs/);
			} else {
				assert.equal(args[referenceIndex + 1], "node");
				if (args[referenceIndex].includes("/platform-worker:")) {
					assert.deepEqual(args.slice(referenceIndex + 2, -1), [
						"--input-type=module",
						"-e",
					]);
					assert.ok(
						args
							.at(-1)
							.endsWith(
								"const {startPlatformWorker}=await import('./dist/index.mjs');const worker=startPlatformWorker({log(){}});worker.stop()",
							),
						"the production Worker probe must import, start and stop the Worker",
					);
				}
				if (
					args[referenceIndex].includes("/platform-api:") ||
					args[referenceIndex].includes("/platform-worker:") ||
					args[referenceIndex].includes("/enterprise-directory-sync:") ||
					args[referenceIndex].includes("/agent-runtime-host:")
				) {
					assert.match(args.at(-1), /package\.json/);
					assert.match(args.at(-1), /dist\/index\.mjs/);
					assert.match(args.at(-1), /TypeScript declarations found/);
					assert.match(args.at(-1), /pnpm-lock\.yaml/);
					assert.match(args.at(-1), /pnpm-workspace\.yaml/);
					assert.match(args.at(-1), /\.package-map\.json/);
				}
			}
		}
		assert.ok(
			calls.indexOf(pushes[0]) >
				calls.findLastIndex((args) => args[0] === "run"),
			"publication must start only after every runtime probe passes",
		);

		await writeFile(join(directory, "docker-state.json"), "{}");
		const checkoutDrift = build(
			join(directory, "checkout-drift.json"),
			directory,
			{ FAKE_GIT_DRIFT: "1" },
		);
		assert.notEqual(checkoutDrift.status, 0);
		assert.match(
			checkoutDrift.stderr,
			/Git checkout changed during image build/,
		);
		await assert.rejects(access(join(directory, "checkout-drift.json")));
		await rm(join(directory, "git-drift"), { force: true });

		await writeFile(join(directory, "docker-state.json"), "{}");
		await writeFile(join(directory, "docker.log"), "");
		const archives = join(directory, "oci-archives");
		await mkdir(archives);
		for (const pass of ["1", "2"]) {
			await writeOciArchive(join(archives, `${pass}.tar`), {
				layers: [
					{ entries: [{ path: "etc/os-release", content: "ID=debian\n" }] },
					{
						entries: [
							{
								path: "var/cache/generated.bin",
								content: `credential-like-${pass}`,
							},
						],
					},
				],
			});
		}
		const drifted = build(join(directory, "drifted.json"), directory, {
			FAKE_DOCKER_DRIFT: "platform-worker",
			FAKE_OCI_ARCHIVE_DIR: archives,
		});
		assert.notEqual(drifted.status, 0);
		assert.match(drifted.stderr, /platformWorker image is not reproducible/);
		assert.match(
			drifted.stderr,
			/^platformWorker reproducibility: layers 2 vs 2; differing indexes: 1$/m,
		);
		assert.match(
			drifted.stderr,
			new RegExp(
				`^platformWorker reproducibility: {3}~ var/cache/generated\\.bin \\(sha256 ${createHash("sha256").update("credential-like-1").digest("hex")} -> ${createHash("sha256").update("credential-like-2").digest("hex")}\\)$`,
				"m",
			),
		);
		assert.ok(!drifted.stderr.includes("credential-like-"));
		assert.ok(
			drifted.stderr
				.trimEnd()
				.endsWith("platformWorker image is not reproducible"),
		);
		const driftCalls = (await readFile(join(directory, "docker.log"), "utf8"))
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
		assert.equal(driftCalls.filter((args) => args[0] === "push").length, 0);
	} finally {
		await rm(ignoredContextPath, { force: true });
		await rm(directory, { recursive: true, force: true });
	}
});

test("image publication requires an explicit repository prefix", async () => {
	const directory = await mkdtemp(join(tmpdir(), "agent-infra-images-prefix-"));
	try {
		await fakes(directory);
		await writeFile(join(directory, "docker-state.json"), "{}");
		const manifestPath = join(directory, "images.json");
		const result = build(manifestPath, directory, {}, null);

		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /image repository prefix is required/);
		await assert.rejects(access(manifestPath));
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("image publication isolates mutable tags by platform", async () => {
	const amd64 = await mkdtemp(join(tmpdir(), "agent-infra-images-amd64-"));
	const arm64 = await mkdtemp(join(tmpdir(), "agent-infra-images-arm64-"));
	try {
		for (const directory of [amd64, arm64]) {
			await fakes(directory);
			await writeFile(join(directory, "docker-state.json"), "{}");
		}
		const amd64ManifestPath = join(amd64, "images.json");
		const arm64ManifestPath = join(arm64, "images.json");
		const amd64Result = build(amd64ManifestPath, amd64);
		const arm64Result = build(arm64ManifestPath, arm64, {
			PLATFORM: "linux/arm64",
		});
		assert.equal(amd64Result.status, 0, amd64Result.stderr);
		assert.equal(arm64Result.status, 0, arm64Result.stderr);

		const publishedReferences = async (directory) =>
			(await readFile(join(directory, "docker.log"), "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
				.filter((args) => args[0] === "push")
				.map((args) => args[1]);
		const amd64References = await publishedReferences(amd64);
		const arm64References = await publishedReferences(arm64);
		assert.equal(amd64References.length, 6);
		assert.equal(arm64References.length, 6);
		assert.ok(
			amd64References.every((reference) =>
				reference.endsWith(`:${commitSha}-linux-amd64`),
			),
		);
		assert.ok(
			arm64References.every((reference) =>
				reference.endsWith(`:${commitSha}-linux-arm64`),
			),
		);
		assert.deepEqual(
			amd64References.filter((reference) =>
				arm64References.includes(reference),
			),
			[],
		);

		for (const manifestPath of [amd64ManifestPath, arm64ManifestPath]) {
			const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
			for (const image of Object.values(manifest.images)) {
				assert.deepEqual(Object.keys(image).toSorted(), [
					"digest",
					"repository",
				]);
			}
		}
	} finally {
		await rm(amd64, { recursive: true, force: true });
		await rm(arm64, { recursive: true, force: true });
	}
});

test("image build rejects unsafe tracked context entries", async () => {
	for (const [record, message] of [
		[`120000 blob ${"a".repeat(40)} 4\tunsafe-link`, /unsupported entry/],
		[`100644 blob ${"b".repeat(40)} 4\t../escape`, /unsafe path/],
	]) {
		const directory = await mkdtemp(
			join(tmpdir(), "agent-infra-images-context-"),
		);
		try {
			await fakes(directory);
			await writeFile(join(directory, "docker-state.json"), "{}");
			const manifestPath = join(directory, "images.json");
			const result = build(manifestPath, directory, {
				FAKE_GIT_TREE_RECORD: record,
			});

			assert.notEqual(result.status, 0);
			assert.match(result.stderr, message);
			await assert.rejects(access(manifestPath));
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}
});

test("image publication rejects an invalid remote digest", async () => {
	const directory = await mkdtemp(join(tmpdir(), "agent-infra-images-remote-"));
	try {
		await fakes(directory);
		await writeFile(join(directory, "docker-state.json"), "{}");
		const manifestPath = join(directory, "images.json");
		const result = build(manifestPath, directory, {
			FAKE_REMOTE_DIGEST: "mutable-tag",
		});

		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /published image digest is invalid/);
		await assert.rejects(access(manifestPath));
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("image publication rejects a valid but mismatching remote digest", async () => {
	const directory = await mkdtemp(
		join(tmpdir(), "agent-infra-images-mismatch-"),
	);
	try {
		await fakes(directory);
		await writeFile(join(directory, "docker-state.json"), "{}");
		const manifestPath = join(directory, "images.json");
		const result = build(manifestPath, directory, {
			FAKE_REMOTE_DIGEST: `sha256:${"f".repeat(64)}`,
		});

		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /published image digest does not match/);
		await assert.rejects(access(manifestPath));
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("image build rejects an effective root runtime user", async () => {
	const directory = await mkdtemp(join(tmpdir(), "agent-infra-images-root-"));
	try {
		await fakes(directory);
		await writeFile(join(directory, "docker-state.json"), "{}");
		const manifestPath = join(directory, "images.json");
		const result = build(manifestPath, directory, { FAKE_RUNTIME_UID: "0" });

		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /effective UID must be non-root/);
		await assert.rejects(access(manifestPath));
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("native runtime probe failure blocks publication of every image", async () => {
	const directory = await mkdtemp(
		join(tmpdir(), "agent-infra-native-probe-failure-"),
	);
	try {
		await fakes(directory);
		await writeFile(join(directory, "docker-state.json"), "{}");
		const manifestPath = join(directory, "images.json");
		const result = build(manifestPath, directory, {
			FAKE_RUNTIME_PROBE_FAIL: "1",
			FAKE_RUNTIME_PROBE_STDERR: JSON.stringify({
				status: "failed",
				stage: "cancel-submit",
				httpStatus: 409,
				responseCode: "RUNTIME_GENERATION_CANCELLED",
				modelRequests: 21,
				startupCode: "synthetic-credential-do-not-log",
			}),
		});
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /Native Codex HTTP\/SSE image probe failed/);
		assert.match(result.stderr, /"stage":"cancel-submit"/);
		assert.match(result.stderr, /"modelRequests":21/);
		assert.ok(!result.stderr.includes("synthetic-credential-do-not-log"));
		await assert.rejects(access(manifestPath));
		const calls = (await readFile(join(directory, "docker.log"), "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.ok(!calls.some((args) => args[0] === "push"));
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("native runtime probe rejects a missing inspected image digest", async () => {
	const directory = await mkdtemp(
		join(tmpdir(), "agent-infra-native-probe-digest-"),
	);
	try {
		await fakes(directory);
		await writeFile(join(directory, "docker-state.json"), "{}");
		const manifestPath = join(directory, "images.json");
		const result = build(manifestPath, directory, {
			FAKE_RUNTIME_DIGEST_MISSING: "1",
		});
		assert.notEqual(result.status, 0);
		assert.match(
			result.stderr,
			/Codex runtime image digest does not match verified build/,
		);
		await assert.rejects(access(manifestPath));
		const calls = (await readFile(join(directory, "docker.log"), "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.ok(!calls.some((args) => args[0] === "push"));
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("acceptance Browser declaration is passed to supported template builds", async () => {
	const directory = await mkdtemp(
		join(tmpdir(), "agent-infra-browser-declaration-"),
	);
	try {
		await fakes(directory);
		await writeFile(join(directory, "docker-state.json"), "{}");
		const browser = {
			schemaVersion: 1,
			capabilityVersion: 1,
			operations: ["navigate"],
			policy: {
				allowedOrigins: ["https://example.test/"],
				maxContexts: 1,
				maxTabs: 1,
				maxPages: 1,
				maxViewportWidth: 1280,
				maxViewportHeight: 720,
				maxConcurrentActions: 1,
				maxDownloads: 1,
				maxDownloadBytes: 1024,
				maxUploadBytes: 1024,
				maxScreenshotBytes: 1024,
				maxBrowserDurationMs: 60_000,
				maxRetainedProfileBytes: 1_000_000,
				navigationTimeoutMs: 15_000,
				actionTimeoutMs: 5_000,
				requireSideEffectConfirmation: true,
				allowUserHandoff: false,
			},
		};
		const result = build(
			join(directory, "images.json"),
			directory,
			{
				STANDARD_BROWSER_DECLARATION: JSON.stringify(browser),
			},
			"registry.example/agent-infra",
			["--images=pi"],
		);
		assert.equal(result.status, 0, result.stderr);
		const calls = (await readFile(join(directory, "docker.log"), "utf8"))
			.trim()
			.split("\n")
			.map(JSON.parse);
		const builds = calls.filter(
			(args) => args[0] === "buildx" && args[1] === "build",
		);
		assert.equal(builds.length, 2);
		assert.ok(
			builds.every((args) =>
				args.includes(
					"STANDARD_BROWSER_FRAGMENT=," +
						'"browser":' +
						JSON.stringify(browser),
				),
			),
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("standard template publication uses stable architecture tags and preserves the Codex probe", async () => {
	const directory = await mkdtemp(
		join(tmpdir(), "agent-infra-template-images-"),
	);
	try {
		await fakes(directory);
		await writeFile(join(directory, "docker-state.json"), "{}");
		const manifestPath = join(directory, "images.json");
		const result = build(
			manifestPath,
			directory,
			{
				IMAGE_TAG: "main",
				FAKE_RUNTIME_TOOL_NAMESPACE_STDERR:
					"bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces.\n",
			},
			"registry.example/agent-infra",
			["--images=codex,claude,opencode,pi"],
		);
		assert.equal(result.status, 0, result.stderr);
		const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
		assert.equal(manifest.commitSha, commitSha);
		assert.deepEqual(Object.keys(manifest.images), [
			"codex",
			"claude",
			"opencode",
			"pi",
		]);
		const calls = (await readFile(join(directory, "docker.log"), "utf8"))
			.trim()
			.split("\n")
			.map(JSON.parse);
		const builds = calls.filter(
			(args) => args[0] === "buildx" && args[1] === "build",
		);
		assert.equal(builds.length, 8);
		for (const template of ["codex", "claude", "opencode", "pi"]) {
			const reference = `registry.example/agent-infra/agent-runtime-${template}:main-linux-amd64`;
			const selected = builds.filter((args) => args.includes(reference));
			assert.equal(selected.length, 2);
			for (const args of selected) {
				assert.equal(args[args.indexOf("--target") + 1], template);
				assert.ok(args.includes(`SOURCE_COMMIT=${commitSha}`));
			}
			assert.ok(
				calls.some((args) => args[0] === "push" && args[1] === reference),
			);
		}
		assert.ok(
			calls.some((args) => args.includes("/probe/runtime-image-probe.mjs")),
		);
		// Only the Codex template is probed here; its FileBridge role is Codex.
		assert.deepEqual(
			calls
				.filter((args) => args.includes("--file-bridge-origin"))
				.map((args) => args[args.indexOf("--file-bridge-origin") + 1]),
			["codex"],
		);
		assert.equal(
			JSON.parse(await readFile(`${manifestPath}.runtime-probe.json`, "utf8"))
				.fileBridgeOrigin.role,
			"codex",
		);
		const { probe } = JSON.parse(
			await readFile(`${manifestPath}.runtime-probe.json`, "utf8"),
		);
		assert.equal(probe.status, "passed");
		assert.deepEqual(probe.containerBoundaryTools, {
			environment: "docker",
			mode: "container-boundary",
			policy: "workspace-write",
			status: "unavailable",
			reason: "namespace-denied",
		});
		assert.equal(probe.processAccess, null);
		assert.ok(probe.checks.includes("host-protected-open-denied"));
		const release = await readFile(
			join(repositoryRoot, "packages/agent-runtime/src/codex-release.json"),
		);
		assert.throws(
			() =>
				validateRuntimeProbe(
					{
						...probe,
						checks: [
							...probe.checks,
							"native-shell-sandboxed-within-conversation",
						],
					},
					release,
					"amd64",
				),
			/image probe evidence is invalid/,
		);
		assert.ok(
			!calls.some((args) => args[0] === "push" && args[1].includes(commitSha)),
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("signed own-entry snapshot fixture builds from the source-bound context", async () => {
	const directory = await mkdtemp(join(tmpdir(), "agent-infra-signed-entry-"));
	try {
		await fakes(directory);
		await writeFile(join(directory, "docker-state.json"), "{}");
		const manifestPath = join(directory, "images.json");
		const result = build(
			manifestPath,
			directory,
			{ IMAGE_TAG: "release-test" },
			"registry.example/agent-infra",
			["--images=signedOwnEntry"],
		);
		assert.equal(result.status, 0, result.stderr);
		const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
		assert.equal(manifest.commitSha, commitSha);
		assert.deepEqual(Object.keys(manifest.images), ["signedOwnEntry"]);
		assert.match(
			manifest.images.signedOwnEntry.digest,
			/^sha256:[a-f0-9]{64}$/u,
		);
		const calls = (await readFile(join(directory, "docker.log"), "utf8"))
			.trim()
			.split("\n")
			.map(JSON.parse);
		const builds = calls.filter(
			(args) => args[0] === "buildx" && args[1] === "build",
		);
		assert.equal(builds.length, 2);
		assert.ok(
			builds.every((args) =>
				args.some(
					(value) =>
						typeof value === "string" &&
						value.endsWith("tests/fixtures/custom-agent-web/Dockerfile.signed"),
				),
			),
		);
		assert.ok(
			builds.every((args) => args.includes(`SOURCE_COMMIT=${commitSha}`)),
		);
		assert.ok(
			calls.some(
				(args) =>
					args[0] === "push" &&
					args[1].includes("custom-agent-web-signed:release-test-linux-amd64"),
			),
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("publication push failures emit redacted categories and stop before remote readback", async () => {
	const directory = await mkdtemp(join(tmpdir(), "agent-infra-push-failure-"));
	try {
		await fakes(directory);
		const sentinel = "credential-sentinel-must-not-appear";
		for (const [index, [error, category]] of [
			["denied: permission_denied: write_package", "authorization"],
			["unauthorized: authentication required", "authorization"],
			["unexpected status: 403 Forbidden", "authorization"],
			["dial tcp: connection reset by peer", "network"],
			["TLS handshake timeout", "network"],
			[
				"unexpected protocol failure; permission/network fields unset",
				"unknown",
			],
		].entries()) {
			await writeFile(join(directory, "docker-state.json"), "{}");
			await writeFile(join(directory, "docker.log"), "");
			const manifestPath = join(directory, `images-${index}.json`);
			const validContext = index % 2 === 0;
			const result = build(
				manifestPath,
				directory,
				{
					FAKE_PUSH_FAILURE_IMAGE: "agent-runtime-host",
					FAKE_PUSH_SENTINEL: `${error}\n${sentinel}`,
					GITHUB_JOB: validContext ? "infrastructure" : `invalid/${sentinel}`,
					GITHUB_RUN_ID: validContext ? "123456789" : sentinel,
					GITHUB_RUN_ATTEMPT: validContext ? "2" : `2\n${sentinel}`,
				},
				"registry.example/agent-infra",
				["--images=runtimeHost"],
			);
			assert.notEqual(result.status, 0);
			const diagnosticLine = result.stderr
				.split("\n")
				.find((line) => line.startsWith("{"));
			assert.ok(diagnosticLine, result.stderr);
			const diagnostic = JSON.parse(diagnosticLine);
			assert.deepEqual(diagnostic, {
				phase: "publish.failure",
				step: "image.push",
				category,
				image: "runtimeHost",
				platform: "linux/amd64",
				source: commitSha,
				commitSha,
				...(validContext
					? { job: "infrastructure", runId: "123456789", runAttempt: "2" }
					: {}),
			});
			assert.ok(!`${result.stdout}${result.stderr}`.includes(sentinel));
			assert.ok(
				!result.stderr.includes(error),
				"raw Docker stderr must not be emitted",
			);
			await assert.rejects(access(manifestPath));
			await assert.rejects(access(`${manifestPath}.runtime-probe.json`));
			const calls = (await readFile(join(directory, "docker.log"), "utf8"))
				.trim()
				.split("\n")
				.map(JSON.parse);
			assert.equal(calls.filter((args) => args[0] === "push").length, 1);
			assert.ok(
				!calls.some((args) => args[0] === "manifest"),
				"failed push must not reach remote readback",
			);
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

for (const [failure, category] of [
	["BuildKit: only one connection allowed", "runner"],
	["unexpected status from GET request: 403 Forbidden", "http"],
	["__missing_docker_binary__", "runner"],
])
	test(`image Buildx failures emit redacted ${category} categories before publication`, async () => {
		const directory = await mkdtemp(
			join(tmpdir(), "agent-infra-build-failure-"),
		);
		try {
			await fakes(directory);
			await writeFile(join(directory, "docker-state.json"), "{}");
			const sentinel = "buildkit-runner-credential-sentinel";
			const result = build(
				join(directory, "images.json"),
				directory,
				{
					...(failure === "__missing_docker_binary__"
						? { DOCKER_BIN: join(directory, "missing-docker") }
						: { FAKE_BUILD_FAILURE_STDERR: `${failure}\n${sentinel}` }),
				},
				"registry.example/agent-infra",
				["--images=runtimeHost"],
			);
			assert.notEqual(result.status, 0);
			const diagnostic = result.stderr
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line.startsWith("{"))
				.map((line) => JSON.parse(line))
				.find((line) => line.phase === "build.failure");
			assert.deepEqual(diagnostic, {
				phase: "build.failure",
				step: "image.build",
				category,
				image: "runtimeHost",
				platform: "linux/amd64",
				source: commitSha,
				commitSha,
			});
			assert.ok(!`${result.stdout}${result.stderr}`.includes(sentinel));
			await assert.rejects(access(join(directory, "images.json")));
			if (failure !== "__missing_docker_binary__") {
				const calls = (await readFile(join(directory, "docker.log"), "utf8"))
					.trim()
					.split("\n")
					.filter(Boolean)
					.map(JSON.parse);
				assert.equal(
					calls.filter((args) => args[0] === "buildx" && args[1] === "build")
						.length,
					1,
				);
				assert.equal(calls.filter((args) => args[0] === "push").length, 0);
			}
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

test("image tag rejects invalid values before invoking Docker", async () => {
	for (const IMAGE_TAG of ["", "main/branch", "tag;command", "a".repeat(129)]) {
		const directory = await mkdtemp(join(tmpdir(), "agent-infra-invalid-tag-"));
		try {
			await fakes(directory);
			const result = build(join(directory, "images.json"), directory, {
				IMAGE_TAG,
			});
			assert.notEqual(result.status, 0);
			assert.match(result.stderr, /IMAGE_TAG is invalid/);
			await assert.rejects(access(join(directory, "docker.log")));
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}
});
