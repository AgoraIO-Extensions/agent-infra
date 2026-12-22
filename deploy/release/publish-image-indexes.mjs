#!/usr/bin/env node

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { sha256 } from "./image-manifest.mjs";
import { runCommand } from "./run-command.mjs";
import { assertArchitectureManifestDigest } from "./image-publication.mjs";

async function main() {
	const [tag, namesArgument, ...paths] = process.argv.slice(2);
	const prefix = process.env.IMAGE_REPOSITORY_PREFIX;
	const commitSha = process.env.GITHUB_SHA;
	assert.match(tag ?? "", /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,114}$/, "image tag is invalid");
	assert.match(prefix ?? "", /^[a-z0-9][a-z0-9./:_-]*$/, "image repository prefix is invalid");
	assert.match(commitSha ?? "", /^[a-f0-9]{40}$/, "source SHA is invalid");
	const names = (namesArgument ?? "").split(",");
	assert.ok(names.every((name) => /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(name)) &&
		new Set(names).size === names.length && paths.length > 0, "image index arguments are invalid");
	const images = new Map(names.map((name) => [`${prefix}/${name}`, new Map()]));
	for (const path of paths) {
		const receipt = JSON.parse(await readFile(path, "utf8"));
		assert.ok(receipt.schemaVersion === 1 && receipt.commitSha === commitSha &&
			receipt.platform === "linux/amd64" && receipt.images &&
			!Array.isArray(receipt.images), "image receipt source or platform is invalid");
		for (const image of Object.values(receipt.images)) {
			const platforms = images.get(image.repository);
			assert.ok(platforms && !platforms.has(receipt.platform) &&
				/^sha256:[a-f0-9]{64}$/.test(image.digest), "image receipt is unexpected, duplicate or invalid");
			platforms.set(receipt.platform, image.digest);
		}
	}
	for (const platforms of images.values()) assert.equal(platforms.size, 1, "image receipt is missing linux/amd64");

	const docker = process.env.DOCKER_BIN ?? "docker";
	const command = (args) => runCommand(docker, ["buildx", "imagetools", ...args], {
		name: "Image index publication", timeoutMs: 10 * 60_000, trimOutput: false,
	});
	const verifiedIndexes = [];
	for (const [repository, platforms] of images) {
		const reference = `${repository}:${tag}`;
		// Preserve the index receipt contract even with a single platform manifest.
		command(["create", "--tag", reference, "--prefer-index=true",
			...Array.from(platforms.values(), (digest) => `${repository}@${digest}`)]);
		const bytes = command(["inspect", "--raw", reference]);
		const index = JSON.parse(bytes);
		assert.equal(index.manifests?.length, 1, "published index must contain only linux/amd64");
		const actual = new Map(index.manifests.map((manifest) => [
			`${manifest.platform?.os}/${manifest.platform?.architecture}`, manifest.digest,
		]));
		assert.deepEqual([...actual].sort(), [...platforms].sort(), "published index differs from verified receipts");
		const indexDigest = `sha256:${sha256(bytes)}`;
		const platformDigests = Object.fromEntries(actual);
		for (const [platform, digest] of Object.entries(platformDigests))
			assertArchitectureManifestDigest({ indexDigest, platformDigests }, platform, digest);
		verifiedIndexes.push({repository, digest: indexDigest});
		console.info(JSON.stringify({
			commitSha,
			reference,
			digest: indexDigest,
			indexDigest,
			platforms: platformDigests,
			platformDigests,
		}));
	}
	// A stable Git tag may promote latest only after every version index passes.
	if (process.env.GITHUB_REF === `refs/tags/${tag}` && /^v[0-9]+\.[0-9]+\.[0-9]+$/.test(tag)) {
		for (const {repository, digest} of verifiedIndexes) {
			if (repository === `${prefix}/ack-4438-receiver`) continue;
			const reference = `${repository}:latest`;
			command(["create", "--tag", reference, `${repository}@${digest}`]);
			const bytes = command(["inspect", "--raw", reference]);
			assert.equal(`sha256:${sha256(bytes)}`, digest, "latest differs from verified version index");
			console.info(JSON.stringify({commitSha, sourceTag: tag, reference, digest}));
		}
	}
}

main().catch((error) => {
	console.error(error instanceof Error ? error.message : "image index publication failed");
	process.exitCode = 1;
});
