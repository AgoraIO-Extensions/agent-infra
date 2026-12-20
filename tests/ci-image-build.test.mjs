import assert from "node:assert/strict";
import test from "node:test";

import {
	deploymentImageTargets,
	imageNames,
	selectedImageNames,
	source,
} from "../deploy/release/ci-image-build.mjs";
import { paseoStdioBuildImageIds } from "../deploy/release/ci-paseo-file-probe.mjs";
import { verifyCodexProductSession } from "../deploy/runtime/paseo/codex-product-probe.mjs";
import {
	paseoDaemonRunArgs,
	passedStdioTests,
} from "../deploy/runtime/paseo/verify-stdio-images.mjs";

test("Codex product probe requires bound receipts and releases only its isolated resources", () => {
	const revision = "a".repeat(40);
	const image = `sha256:${"b".repeat(64)}`;
	const receipt = {
		schemaVersion: 1,
		sourceRevision: revision,
		provider: "codex",
		nativeVersion: "0.153.0",
		paseoVersion: "0.17.4",
		skill: {
			accepted: true,
			parameter: "format=bullets",
			load: "LOAD_UNPROVEN",
			reason: "NO_TRUSTED_LOAD_RECEIPT",
		},
		compact: {
			originalTurn: true,
			contextCompaction: true,
			authorizedRequests: 1,
			completed: true,
		},
		readback: { originalSession: true, modelRequests: 0, newNativeSockets: 0 },
	};
	for (const variant of [
		"passed",
		"untrusted",
		"startup",
		"product",
		"cleanup",
	]) {
		const calls = [];
		const command = (args) => {
			calls.push(args);
			if (args[0] === "run") {
				if (
					variant === "startup" &&
					args.includes("container:" + "c".repeat(64))
				)
					throw new Error("synthetic-secret");
				return (args.includes("--network=none") ? "c" : "d").repeat(64);
			}
			if (args[0] === "wait") return variant === "product" ? "1" : "0";
			if (args[0] === "inspect") return "true";
			if (args[0] === "logs") {
				if (variant === "product")
					return JSON.stringify({ failure: "manual-compaction" });
				if (variant === "untrusted")
					return JSON.stringify({ ...receipt, raw: "synthetic-secret" });
				return JSON.stringify(receipt);
			}
			if (args[0] === "volume" && args[1] === "rm" && variant === "cleanup")
				throw new Error("synthetic-secret");
			if (args[0] === "volume" && args[1] === "ls")
				return args.find((arg) => arg.startsWith("name=")).slice(5);
			return "";
		};
		const result = verifyCodexProductSession(command, image, revision);
		assert.equal(result.status, variant === "passed" ? "passed" : "failed");
		if (variant === "product") assert.equal(result.stage, "manual-compaction");
		assert.equal(JSON.stringify(result).includes("synthetic-secret"), false);
		const [host, companion] = calls.filter((args) => args[0] === "run");
		for (const args of [host, companion]) {
			assert.ok(
				args.includes(image) &&
					args.includes("--read-only") &&
					args.includes("1000:1000"),
			);
			assert.ok(
				args.includes("--cap-drop=ALL") &&
					args.includes("--security-opt=no-new-privileges"),
			);
			assert.ok(
				args.every((arg) => !arg.startsWith("--pid") && arg !== "--privileged"),
			);
		}
		assert.ok(
			host.includes("--network=none") &&
				companion.includes("container:" + "c".repeat(64)),
		);
		assert.ok(
			companion.includes("/usr/bin/tini") &&
				companion.includes("/opt/paseo/companion.mjs"),
		);
		assert.equal(
			calls.filter((args) => args.slice(0, 2).join(" ") === "container rm")
				.length,
			2,
		);
		assert.equal(
			calls.filter((args) => args.slice(0, 2).join(" ") === "volume rm").length,
			4,
		);
	}
});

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
