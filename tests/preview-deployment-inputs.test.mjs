import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import {
	packInputs,
	readInputs,
} from "../deploy/ack/preview-deployment-inputs.ts";

const repository = "AgoraIO-Extensions/agent-infra";
function inputs(t) {
	const dir = mkdtempSync(join(tmpdir(), "preview-package-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const git = (...args) =>
		execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
	git("init", "-q");
	const file = (path) => join(dir, "agent-infra", path);
	for (const path of [
		"deploy.sh",
		"values.schema.json",
		"values-p1.yaml",
		"values-generic-chart-p1.yaml",
		"environments/p1/lane.json",
		".secrets/p1/secrets.json",
		".secrets/p1/material/example",
		".secrets/prod/material/example",
		"environments/p2/lane.json",
	]) {
		mkdirSync(dirname(file(path)), { recursive: true });
		writeFileSync(file(path), path);
	}
	symlinkSync("material/example", file(".secrets/p1/same-material"));
	const commit = () => {
		git("add", "-f", "agent-infra");
		git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=f@example.invalid",
			"commit",
			"-qm",
			"fixture",
		);
		return git("rev-parse", "HEAD");
	};
	return { dir, file, commit };
}

test("the consumer receives only p1 files from the bound commit, including schema and in-slot aliases", (t) => {
	const { dir, file, commit } = inputs(t);
	const source = commit();
	writeFileSync(file(".secrets/p1/material/example"), "uncommitted");
	const bytes = packInputs(dir, source);
	const files = JSON.parse(gunzipSync(bytes));
	assert.ok(files["values.schema.json"]);
	assert.equal(
		files[".secrets/p1/same-material"],
		files[".secrets/p1/material/example"],
	);
	assert.equal(
		Buffer.from(files[".secrets/p1/same-material"], "base64").toString(),
		".secrets/p1/material/example",
	);
	assert.ok(
		Object.keys(files).every(
			(key) => !key.includes("/prod/") && !key.includes("/p2/"),
		),
	);
	const command = join(dir, "kubectl");
	writeFileSync(command, '#!/bin/sh\ncat "$FAKE_SECRET"\n', { mode: 0o700 });
	const env = {
		PATH: dir + ":" + process.env.PATH,
		FAKE_SECRET: join(dir, "secret.json"),
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REPOSITORY: repository,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_WORKFLOW_REF:
			repository + "/.github/workflows/deploy-preview.yml@refs/heads/main",
		GITHUB_RUN_ID: "42",
		GITHUB_RUN_ATTEMPT: "2",
	};
	const secret = (packed, extra = {}) => {
		const binding = {
			commit: source,
			run: "42",
			attempt: "2",
			sha256: createHash("sha256").update(packed).digest("hex"),
			...extra,
		};
		writeFileSync(
			env.FAKE_SECRET,
			JSON.stringify({
				type: "Opaque",
				metadata: {
					namespace: "agent-infra-preview-control",
					name: "p1-deploy-input",
					resourceVersion: "1",
				},
				data: {
					"inputs.gz": packed.toString("base64"),
					"binding.json": Buffer.from(JSON.stringify(binding)).toString(
						"base64",
					),
				},
			}),
		);
	};
	const work = join(dir, "consumer");
	mkdirSync(work);
	for (const invalid of [
		{ attempt: "1" },
		{ run: "41" },
		{ sha256: "0".repeat(64) },
		{ commit: "f".repeat(40) },
	]) {
		secret(bytes, invalid);
		assert.throws(
			() => readInputs(work, "fake", source, env),
			/PREVIEW_DEPLOY_INPUT_INVALID/u,
		);
		assert.ok(!existsSync(join(work, "agent-infra")));
	}
	secret(bytes);
	const root = readInputs(work, "fake", source, env);
	assert.equal(
		readFileSync(join(root, ".secrets/p1/same-material"), "utf8"),
		".secrets/p1/material/example",
	);
	const invalidWork = join(dir, "invalid");
	mkdirSync(invalidWork);
	secret(
		gzipSync(JSON.stringify({ ...files, "../outside": files["deploy.sh"] })),
	);
	assert.throws(
		() => readInputs(invalidWork, "fake", source, env),
		/PREVIEW_DEPLOY_INPUT_INVALID/u,
	);
	assert.ok(!existsSync(join(invalidWork, "outside")));
});

test("a p1 alias pointing outside the slot fails before publication", (t) => {
	const { dir, file, commit } = inputs(t);
	symlinkSync("../prod/material/example", file(".secrets/p1/outside"));
	assert.throws(
		() => packInputs(dir, commit()),
		/PREVIEW_DEPLOY_INPUT_INVALID/u,
	);
});
