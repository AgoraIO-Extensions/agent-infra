import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { parseMirrorReferences } from "../deploy/release/image-mirror.ts";

const cli = resolve("deploy/release/preview-image.ts");
const sha = "a".repeat(40);
const marker = "synthetic-registry-credential";

function run(t, scenario, image = "web") {
	const root = mkdtempSync(join(tmpdir(), "preview-build-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const tool of ["docker", "skopeo"]) {
		const file = join(root, tool);
		writeFileSync(
			file,
			`#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const env = process.env;
const scenario = env.SCENARIO;
const config = {os: "linux", architecture: scenario === "wrong-platform" ? "arm64" : "amd64", config: {
  Labels: {"org.opencontainers.image.revision": scenario === "wrong-sha" ? "b".repeat(40) : env.PREVIEW_SHA}
}};
const mediaType = scenario === "index" ? "application/vnd.oci.image.index.v1+json" : "application/vnd.oci.image.manifest.v1+json";
const built = path.join(env.RUNNER_TEMP, "published");
fs.appendFileSync(path.join(env.RUNNER_TEMP, "trace"), JSON.stringify({tool: ${JSON.stringify(tool)}, args, tokenInEnv: Object.hasOwn(env, "GHCR_TOKEN")}) + "\\n");
if (args[0] === "login" && !fs.readFileSync(0, "utf8").includes("synthetic-")) process.exit(1);
if (args[0] === "copy") {
  if (scenario === "copy-error") process.exit(1);
  const digest = "sha256:" + require("node:crypto").createHash("sha256").update(JSON.stringify({mediaType})).digest("hex");
  fs.writeFileSync(args[args.indexOf("--digestfile") + 1], scenario === "changed-tag" ? "other-digest" : digest);
  fs.writeFileSync(built, "true");
}
if (args.includes("--raw")) {
  if (scenario === "registry-error") { process.stderr.write("secret backend location"); process.exit(1); }
  if ((scenario === "fresh" || scenario === "copy-error" || scenario === "changed-tag") && !fs.existsSync(built)) {
    process.stderr.write("manifest unknown"); process.exit(1);
  }
  process.stdout.write(JSON.stringify({mediaType}));
}
if (args.includes("--config")) process.stdout.write(JSON.stringify(config));
`,
		);
		chmodSync(file, 0o700);
	}
	const run = spawnSync(process.execPath, [cli], {
		encoding: "utf8",
		env: {
			...process.env,
			SCENARIO: scenario,
			PREVIEW_IMAGE: image,
			PREVIEW_SHA: sha,
			RUNNER_TEMP: root,
			PATH: root + ":" + process.env.PATH,
			GHCR_TOKEN: marker,
		},
	});
	const trace = readFileSync(join(root, "trace"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.equal(
		trace.some(
			(call) => call.tokenInEnv || call.args.join(" ").includes(marker),
		),
		false,
	);
	assert.equal(
		readdirSync(root).some((name) => name.startsWith("preview-image-")),
		false,
	);
	const file = join(root, "preview-image.json");
	return {
		status: run.status,
		output: run.stdout + run.stderr,
		receipt: existsSync(file) && JSON.parse(readFileSync(file, "utf8")),
		trace,
	};
}

test("fresh amd64 preview uses a frozen Git context and yields a mirrorable digest", (t) => {
	const { status, output, trace, receipt } = run(
		t,
		"fresh",
		"agent-runtime-codex",
	);
	assert.equal(status, 0, output);
	const docker = trace.find((call) => call.tool === "docker").args;
	assert.ok(docker.includes("linux/amd64"));
	assert.equal(
		docker.at(-1),
		"https://github.com/AgoraIO-Extensions/agent-infra.git#" + sha,
	);
	assert.equal(
		docker[docker.indexOf("--file") + 1],
		"apps/agent-runtime-host/Dockerfile",
	);
	assert.equal(docker[docker.indexOf("--target") + 1], "codex");
	assert.equal(
		docker.some((arg) => arg.includes("auth.json")),
		false,
	);
	const digest =
		"sha256:" +
		createHash("sha256")
			.update(
				JSON.stringify({
					mediaType: "application/vnd.oci.image.manifest.v1+json",
				}),
			)
			.digest("hex");
	assert.deepEqual(receipt, {
		sourceSha: sha,
		name: "agent-runtime-codex",
		status: "published",
		digest,
		source:
			"ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@" + digest,
	});
	assert.equal(parseMirrorReferences(receipt.source).images[0].digest, digest);
});

test("retry reuses the verified single-platform manifest", (t) => {
	const result = run(t, "present");
	assert.equal(result.status, 0, result.output);
	assert.equal(result.receipt.status, "present");
	assert.equal(
		result.trace.some(
			(call) => call.tool === "docker" || call.args[0] === "copy",
		),
		false,
	);
});

for (const [scenario, error] of [
	["registry-error", "PREVIEW_IMAGE_LOOKUP_FAILED"],
	["wrong-platform", "PREVIEW_IMAGE_SOURCE_MISMATCH"],
	["wrong-sha", "PREVIEW_IMAGE_SOURCE_MISMATCH"],
	["index", "PREVIEW_IMAGE_READBACK_FAILED"],
	["copy-error", "PREVIEW_IMAGE_PUBLISH_FAILED"],
	["changed-tag", "PREVIEW_IMAGE_READBACK_FAILED"],
]) {
	test("fails closed on " + scenario, (t) => {
		const result = run(t, scenario);
		assert.equal(result.status, 1);
		assert.equal(result.output.trim(), error);
		assert.equal(result.receipt, false);
	});
}
