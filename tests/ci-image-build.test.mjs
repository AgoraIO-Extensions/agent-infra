import assert from "node:assert/strict";
import test from "node:test";

import {
	deploymentImageTargets,
	imageNames,
	selectedImageNames,
	source,
} from "../deploy/release/ci-image-build.mjs";
import { paseoStdioBuildImageIds } from "../deploy/release/ci-paseo-file-probe.mjs";
import {
	paseoDaemonRunArgs,
	passedStdioTests,
} from "../deploy/runtime/paseo/verify-stdio-images.mjs";

test("Paseo daemon tests retain isolation flags on both sides of entrypoint", () => {
	const isolated = [
		"run",
		"--rm",
		"--network=none",
		"--cap-drop=ALL",
		"--security-opt=no-new-privileges",
		"--entrypoint",
		"/usr/local/bin/node",
		"--read-only",
		"--tmpfs",
		"/run/paseo-stdio:rw,uid=1000,gid=1000,mode=0700",
	];
	const options = paseoDaemonRunArgs(isolated);
	assert.deepEqual(
		options,
		isolated.map((value) =>
			value === "/usr/local/bin/node" ? "/opt/paseo/bin/node" : value,
		),
	);
	assert.equal(isolated[6], "/usr/local/bin/node");
	assert.throws(() => paseoDaemonRunArgs(["run", "--read-only"]));
});

test("deployment image source covers the tracked production action workspace", async () => {
	const { workspaces } = await source();
	assert.ok(workspaces.includes("deploy/ack/production-action"));
});

test("image build defaults to every deployment image", () => {
	assert.deepEqual(selectedImageNames(), imageNames);
});

test("image build accepts a unique selected image list", () => {
	assert.deepEqual(selectedImageNames("--images=web,agent-runtime-host"), [
		"web",
		"agent-runtime-host",
	]);
});

test("image build accepts the Agents Anywhere provider adapter", () => {
	assert.deepEqual(selectedImageNames("--images=agents-anywhere-adapter"), [
		"agents-anywhere-adapter",
	]);
});

test("image build rejects empty, duplicate, and unknown selections", () => {
	for (const value of ["--images=", "--images=web,web", "--images=missing"]) {
		assert.throws(() => selectedImageNames(value), /image selection/);
	}
});

test("Paseo validation builds each final image once and scopes the browser declaration", () => {
	const runtime = {
		name: "agent-runtime-host",
		dockerfile: "apps/agent-runtime-host/Dockerfile",
	};
	assert.deepEqual(deploymentImageTargets(["agent-runtime-host"], false), [
		runtime,
	]);
	assert.deepEqual(
		deploymentImageTargets(["agent-runtime-host"], true).slice(1),
		[
			{ name: "agent-runtime-codex", role: "codex", browserProbe: false },
			{ name: "agent-runtime-claude", role: "claude", browserProbe: true },
			{ name: "agent-runtime-opencode", role: "opencode", browserProbe: true },
			{ name: "agent-runtime-pi", role: "pi", browserProbe: false },
		].map((target) => ({ ...target, dockerfile: runtime.dockerfile })),
	);
});

test("Paseo stdio uses four ordered immutable IDs from the same Linux build manifest", () => {
	const images = ["pi", "claude", "codex", "opencode"].map((role, index) => ({
		name: `agent-runtime-${role}`,
		templateTarget: role,
		os: "linux",
		architecture: "amd64",
		imageId: `sha256:${String(index + 1).repeat(64)}`,
	}));
	assert.deepEqual(
		paseoStdioBuildImageIds({ images }),
		[2, 1, 3, 0].map((index) => images[index].imageId),
	);
	assert.throws(() => paseoStdioBuildImageIds({ images: images.slice(1) }));
	assert.throws(() =>
		paseoStdioBuildImageIds({ images: [...images, images[0]] }),
	);
	for (const invalid of [
		{ templateTarget: "runner" },
		{ architecture: "arm64" },
		{ os: "darwin" },
		{ imageId: "agent-runtime-pi:latest" },
		{ imageId: images[1].imageId },
	]) {
		assert.throws(() =>
			paseoStdioBuildImageIds({
				images: [{ ...images[0], ...invalid }, ...images.slice(1)],
			}),
		);
	}
});

test("Paseo stdio only accepts a complete Linux test result", () => {
	const clean = [
		"# tests 2",
		"# pass 2",
		"# fail 0",
		"# cancelled 0",
		"# skipped 0",
		"# todo 0",
	].join("\n");
	assert.equal(passedStdioTests(clean), 2);
	for (const invalid of [
		clean.replace("# pass 2", "# pass 1"),
		clean.replace("# skipped 0", "# skipped 1"),
		clean.replace("# cancelled 0", "# cancelled 1"),
		clean.replace("# fail 0", "# fail 1"),
		clean.replace("# todo 0", "# todo 1"),
		clean.replace("# tests 2", "# tests 0"),
		clean.replace("# tests 2", ""),
	]) {
		assert.throws(
			() => passedStdioTests(invalid),
			/incomplete Linux test result/,
		);
	}
});
