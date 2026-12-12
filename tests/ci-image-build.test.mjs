import assert from "node:assert/strict";
import test from "node:test";

import {
	imageNames,
	selectedImageNames,
	source,
} from "../deploy/release/ci-image-build.mjs";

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
