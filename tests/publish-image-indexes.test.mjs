import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import {
	assertArchitectureManifestDigest,
	selectArchitectureManifestDigest,
} from "../deploy/release/image-publication.mjs";

const root = resolve(import.meta.dirname, "..");
const sha = "1".repeat(40);
const prefix = "registry.example/agent-infra";
const names = [
	"agent-runtime-host",
	"agent-runtime-codex",
	"agent-runtime-claude",
	"agent-runtime-opencode",
	"agent-runtime-pi",
	"custom-agent-base",
	"agents-anywhere-adapter",
	"ack-4438-receiver",
];

const publication = {
	indexDigest: `sha256:${"f".repeat(64)}`,
	platformDigests: {
		"linux/amd64": `sha256:${"a".repeat(64)}`,
		"linux/arm64": `sha256:${"b".repeat(64)}`,
	},
};

test("publication metadata selects architecture manifests and rejects the index digest", () => {
	assert.equal(
		selectArchitectureManifestDigest(publication, "linux/amd64"),
		publication.platformDigests["linux/amd64"],
	);
	assert.equal(
		assertArchitectureManifestDigest(
			publication,
			"linux/arm64",
			publication.platformDigests["linux/arm64"],
		),
		publication.platformDigests["linux/arm64"],
	);
	assert.throws(
		() =>
			assertArchitectureManifestDigest(
				publication,
				"linux/amd64",
				publication.indexDigest,
			),
		/architecture manifest digest/,
	);
	assert.throws(
		() =>
			selectArchitectureManifestDigest(
				{
					...publication,
					platformDigests: {
						...publication.platformDigests,
						"linux/amd64": publication.indexDigest,
					},
				},
				"linux/amd64",
			),
		/architecture manifest digest/,
	);
});

test("full-release indexes accept one linux/amd64 receipt per image and reject missing, mixed or foreign architectures", async () => {
	const temp = await mkdtemp(join(tmpdir(), "agent-infra-indexes-"));
	try {
		const receipt = {
			schemaVersion: 1,
			commitSha: sha,
			platform: "linux/amd64",
			images: Object.fromEntries(
				names.map((name) => [
					name,
					{
						repository: `${prefix}/${name}`,
						digest: `sha256:${"2".repeat(64)}`,
					},
				]),
			),
		};
		const path = join(temp, "amd64.json");
		const log = join(temp, "docker.log");
		const docker = join(temp, "docker.mjs");
		await writeFile(
			docker,
			`#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(process.env.DOCKER_LOG, JSON.stringify(args) + '\\n');
if(args[1] === 'imagetools' && args[2] === 'inspect') console.log(JSON.stringify({manifests:(process.env.FAKE_EXTRA_ARCH ? ['amd64','arm64'] : ['amd64']).map((architecture,index)=>({digest:'sha256:'+((process.env.FAKE_WRONG_INDEX || (process.env.FAKE_WRONG_LATEST && args.at(-1).endsWith(":latest"))) ? "9" : String(index+2)).repeat(64),platform:{os:'linux',architecture}}))}));
`,
		);
		await chmod(docker, 0o755);
		const run = (extra = {}, tag = "main") =>
			spawnSync(
				process.execPath,
				[
					join(root, "deploy/release/publish-image-indexes.mjs"),
					tag,
					names.join(","),
					path,
				],
				{
					encoding: "utf8",
					env: {
						...process.env,
						GITHUB_SHA: sha,
						GITHUB_REF: "refs/heads/main",
						IMAGE_REPOSITORY_PREFIX: prefix,
						DOCKER_BIN: docker,
						DOCKER_LOG: log,
						...extra,
					},
				},
			);
		await writeFile(path, JSON.stringify(receipt));
		const result = run();
		assert.equal(result.status, 0, result.stderr);
		const calls = (await readFile(log, "utf8"))
			.trim()
			.split("\n")
			.map(JSON.parse);
		const creates = calls.filter((args) => args[2] === "create");
		assert.equal(creates.length, names.length);
		for (const [index, args] of creates.entries())
			assert.deepEqual(args, [
				"buildx",
				"imagetools",
				"create",
				"--tag",
				`${prefix}/${names[index]}:main`,
				"--prefer-index=true",
				`${prefix}/${names[index]}@sha256:${"2".repeat(64)}`,
			]);
		const release = run({ GITHUB_REF: "refs/tags/v1.2.3" }, "v1.2.3");
		assert.equal(release.status, 0, release.stderr);
		const releaseCalls = (await readFile(log, "utf8"))
			.trim()
			.split("\n")
			.map(JSON.parse);
		assert.deepEqual(
			releaseCalls
				.filter((args) => args[2] === "create" && args[4].endsWith(":v1.2.3"))
				.map((args) => args[4]),
			names.map((name) => `${prefix}/${name}:v1.2.3`),
		);
		const latestCalls = releaseCalls.filter(
			(args) => args[2] === "create" && args[4].endsWith(":latest"),
		);
		assert.equal(latestCalls.length, names.length - 1);
		assert.ok(!release.stdout.includes("/ack-4438-receiver:latest"));
		const versionIndexes = release.stdout
			.trim()
			.split("\n")
			.map(JSON.parse)
			.filter((value) => value.reference.endsWith(":v1.2.3"));
		for (const row of versionIndexes) {
			assert.deepEqual(row.platformDigests, {
				"linux/amd64": `sha256:${"2".repeat(64)}`,
			});
		}
		const lastVersionReadback = releaseCalls.findLastIndex(
			(args) => args[2] === "inspect" && args.at(-1).endsWith(":v1.2.3"),
		);
		for (const [index, args] of latestCalls.entries()) {
			assert.deepEqual(args, [
				"buildx",
				"imagetools",
				"create",
				"--tag",
				`${prefix}/${names[index]}:latest`,
				`${prefix}/${names[index]}@${versionIndexes[index].digest}`,
			]);
			assert.ok(releaseCalls.indexOf(args) > lastVersionReadback);
		}
		for (const [tag, ref] of [
			["v1.2.4-rc.1", "refs/tags/v1.2.4-rc.1"],
			["v1.2.4", "refs/heads/main"],
			["smoke-123-1", "refs/heads/fix/3741-docker-setup-v5"],
		]) {
			await rm(log, { force: true });
			const result = run({ GITHUB_REF: ref }, tag);
			assert.equal(result.status, 0, result.stderr);
			const calls = (await readFile(log, "utf8"))
				.trim()
				.split("\n")
				.map(JSON.parse);
			assert.ok(
				!calls.some(
					(args) => args[2] === "create" && args[4].endsWith(":latest"),
				),
			);
		}
		for (const mutate of [
			(value) => {
				value.commitSha = "9".repeat(40);
			},
			(value) => {
				delete value.images[names[0]];
			},
			(value) => {
				value.images[names[0]].digest = "latest";
			},
			(value) => {
				value.images.unexpected = {
					repository: `${prefix}/web`,
					digest: `sha256:${"4".repeat(64)}`,
				};
			},
			(value) => {
				value.platform = "linux/arm64";
			},
			(value) => {
				value.images.duplicate = value.images[names[0]];
			},
		]) {
			await rm(log, { force: true });
			const changed = structuredClone(receipt);
			mutate(changed);
			await writeFile(path, JSON.stringify(changed));
			const failure = run();
			assert.notEqual(failure.status, 0);
			assert.match(failure.stderr, /receipt/);
			await assert.rejects(readFile(log));
		}

		await writeFile(path, JSON.stringify(receipt));
		const extra = run({ FAKE_EXTRA_ARCH: "true" });
		assert.notEqual(extra.status, 0);
		assert.match(extra.stderr, /published index/);
		const wrongIndex = run(
			{ FAKE_WRONG_INDEX: "true", GITHUB_REF: "refs/tags/v1.2.3" },
			"v1.2.3",
		);
		assert.notEqual(wrongIndex.status, 0);
		assert.match(
			wrongIndex.stderr,
			/published index differs from verified receipts/,
		);
		const failureCalls = (await readFile(log, "utf8"))
			.trim()
			.split("\n")
			.map(JSON.parse);
		assert.ok(
			!failureCalls.some(
				(args) => args[2] === "create" && args[4].endsWith(":latest"),
			),
		);
		const wrongLatest = run(
			{ FAKE_WRONG_LATEST: "true", GITHUB_REF: "refs/tags/v1.2.3" },
			"v1.2.3",
		);
		assert.notEqual(wrongLatest.status, 0);
		assert.match(
			wrongLatest.stderr,
			/latest differs from verified version index/,
		);
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
});
