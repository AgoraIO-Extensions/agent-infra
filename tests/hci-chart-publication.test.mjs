import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";
import { packageChart } from "../deploy/hci/chart-package.mjs";

const source = "1".repeat(40);
const differentSource = "2".repeat(40);

function fixture(t) {
	const directory = mkdtempSync(join(tmpdir(), "hci-chart-release-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const bin = join(directory, "bin");
	const registry = join(directory, "registry");
	mkdirSync(bin);
	mkdirSync(registry);
	const cli = resolve("tests/fixtures/hci-chart/registry-cli.mjs");
	for (const command of ["helm", "git", "oras"]) {
		writeFileSync(
			join(bin, command),
			`#!/bin/sh\nexec "${process.execPath}" "${cli}" ${command} "$@"\n`,
			{ mode: 0o755 },
		);
	}
	const realHelm = execFileSync("sh", ["-c", "command -v helm"], {
		encoding: "utf8",
	}).trim();
	return {
		registry,
		run(attempt, failure = "", commit = source, prepare = () => undefined) {
			const output = join(directory, `attempt-${attempt}`);
			mkdirSync(output);
			const receiptPath = join(output, "release.json");
			prepare(receiptPath);
			const result = spawnSync(
				process.execPath,
				["deploy/hci/chart-package.mjs", output, "--publish"],
				{
					encoding: "utf8",
					env: {
						...process.env,
						PATH: `${bin}${delimiter}${process.env.PATH}`,
						FIXTURE_REGISTRY: registry,
						FIXTURE_REAL_HELM: realHelm,
						FIXTURE_FAILURE: failure,
						GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
						GITHUB_EVENT_NAME: "workflow_dispatch",
						GITHUB_REF: "refs/heads/main",
						GITHUB_REF_PROTECTED: "true",
						GITHUB_WORKFLOW_REF:
							"AgoraIO-Extensions/agent-infra/.github/workflows/publish-hci-chart.yml@refs/heads/main",
						GITHUB_SHA: commit,
						GITHUB_RUN_ID: String(12344 + attempt),
						GITHUB_RUN_ATTEMPT: String(attempt),
						HELM_REGISTRY_CONFIG: join(directory, "fake-registry-config.json"),
					},
				},
			);
			return { result, receiptPath };
		},
		assertSinglePush() {
			assert.equal(readFileSync(join(registry, "writes"), "utf8"), "push\n");
		},
	};
}

const checksum = (bytes) =>
	`sha256:${createHash("sha256").update(bytes).digest("hex")}`;

for (const failure of [
	"push-response",
	"manifest-read",
	"package-read",
	"package-validation",
	"receipt-write",
	"artifact-upload",
]) {
	test(`an interrupted ${failure} is recovered from the original artifact without a second push`, (t) => {
		const lane = fixture(t);
		const first = lane.run(1, failure, source, (path) => {
			if (failure === "receipt-write")
				writeFileSync(path, "local write blocked");
		});
		if (failure === "artifact-upload") {
			assert.equal(first.result.status, 0, first.result.stderr);
			assert.equal(
				JSON.parse(readFileSync(first.receiptPath, "utf8")).operation,
				"published",
			);
		} else {
			assert.equal(first.result.status, 1);
			if (failure !== "receipt-write") assert(!existsSync(first.receiptPath));
		}
		lane.assertSinglePush();
		const retry = lane.run(2);
		assert.equal(retry.result.status, 0, retry.result.stderr);
		const receipt = JSON.parse(readFileSync(retry.receiptPath, "utf8"));
		assert.equal(receipt.operation, "recovered");
		assert.equal(receipt.commit, source);
		assert.equal(receipt.publishedRunId, "12345");
		assert.equal(receipt.publishedRunAttempt, "1");
		assert.equal(receipt.receiptRunId, "12346");
		assert.equal(receipt.receiptRunAttempt, "2");
		assert(
			!existsSync(
				join(dirname(retry.receiptPath), "agents-anywhere-0.2.8.tgz"),
			),
		);
		assert.equal(
			receipt.packageDigest,
			checksum(readFileSync(join(lane.registry, "chart.tgz"))),
		);
		assert.equal(
			receipt.manifestDigest,
			checksum(readFileSync(join(lane.registry, "manifest.json"))),
		);
		assert(receipt.oci.endsWith(`@${receipt.manifestDigest}`));
		lane.assertSinglePush();
	});
}

test("recovery rejects an artifact from a different protected source even when Chart files coincide", (t) => {
	const lane = fixture(t);
	assert.equal(lane.run(1).result.status, 0);
	const retry = lane.run(2, "", differentSource);
	assert.equal(retry.result.status, 1);
	assert.match(retry.result.stderr, /OCI Chart publication source differs/);
	assert(!existsSync(retry.receiptPath));
	lane.assertSinglePush();
});

test("an existing artifact with incomplete or wrong publication metadata never gets adopted", (t) => {
	const lane = fixture(t);
	assert.equal(lane.run(1).result.status, 0);
	const path = join(lane.registry, "manifest.json");
	const original = JSON.parse(readFileSync(path, "utf8"));
	for (const [index, mutate] of [
		(annotations) => {
			delete annotations["io.agora.agent-infra.chart.run-attempt"];
		},
		(annotations) => {
			delete annotations["org.opencontainers.image.revision"];
		},
		(annotations) => {
			annotations["io.agora.agent-infra.chart.reference"] =
				"synthetic.example/other:0.2.8";
		},
	].entries()) {
		const changed = structuredClone(original);
		mutate(changed.annotations);
		writeFileSync(path, JSON.stringify(changed));
		const retry = lane.run(2 + index);
		assert.equal(retry.result.status, 1);
		assert.match(retry.result.stderr, /OCI Chart publication source differs/);
		assert(!existsSync(retry.receiptPath));
	}
	lane.assertSinglePush();
});

test("a self-consistent OCI package with a changed Chart file is rejected", (t) => {
	const lane = fixture(t);
	assert.equal(lane.run(1).result.status, 0);
	const path = join(lane.registry, "manifest.json");
	const manifest = JSON.parse(readFileSync(path, "utf8"));
	const staged = mkdtempSync(join(tmpdir(), "hci-other-chart-"));
	t.after(() => rmSync(staged, { recursive: true, force: true }));
	const chart = join(staged, "chart");
	cpSync("deploy/hci/chart", chart, { recursive: true });
	appendFileSync(
		join(chart, "values.yaml"),
		"\n# A different synthetic Chart source.\n",
	);
	const archive = packageChart(chart, staged);
	const bytes = readFileSync(archive);
	writeFileSync(join(lane.registry, "chart.tgz"), bytes);
	manifest.layers[0].digest = checksum(bytes);
	manifest.layers[0].size = bytes.length;
	writeFileSync(path, JSON.stringify(manifest));
	const retry = lane.run(2);
	assert.equal(retry.result.status, 1);
	assert.match(retry.result.stderr, /Chart package differs at values.yaml/);
	assert(!existsSync(retry.receiptPath));
	lane.assertSinglePush();
});
