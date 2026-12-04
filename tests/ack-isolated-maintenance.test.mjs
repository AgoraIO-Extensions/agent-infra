import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("the maintenance CLI rejects unprotected sources before it needs any private inputs", () => {
	const repository = "AgoraIO-Extensions/agent-infra";
	const env = {
		PATH: process.env.PATH,
		GITHUB_REPOSITORY: repository,
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "false",
		GITHUB_WORKFLOW_REF:
			repository + "/.github/workflows/maintain-ack-4405.yml@refs/heads/main",
		GITHUB_SHA: "a".repeat(40),
	};
	const result = spawnSync(
		process.execPath,
		["deploy/ack/isolated-maintenance.ts"],
		{ env, encoding: "utf8" },
	);
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.equal(result.stderr, "ACK_4405_UNTRUSTED_SOURCE\n");
});

const namespace = "ack-community-m1-4405";
const oldDigest = "sha256:" + "1".repeat(64);
const newDigest = "sha256:" + "2".repeat(64);
const codeDigest = "sha256:" + "3".repeat(64);
const source = "a".repeat(40);
const {
	assertMaintenanceImages,
	assertSingleFieldRender,
	assertTarget,
	writeStoredChart,
} = await import("../deploy/ack/isolated-maintenance.ts");

test("the isolated namespace UID and bootstrap installation are mandatory", () => {
	const target = {
		namespace,
		namespaceUid: "original-uid",
		installationId: "original-install",
		clusterUid: "original-cluster",
	};
	const cluster = { metadata: { uid: target.clusterUid } };
	const installed = {
		metadata: {
			name: namespace,
			uid: target.namespaceUid,
			labels: { "agent-infra.agora.io/bootstrap-id": target.installationId },
		},
	};
	assert.equal(
		assertTarget(target, source, cluster, installed).namespaceUid,
		target.namespaceUid,
	);
	for (const change of [
		{ namespace: "agent-infra-preview-p1" },
		{ namespaceUid: "another-uid" },
		{ installationId: "another-install" },
	]) {
		assert.throws(
			() => assertTarget({ ...target, ...change }, source, cluster, installed),
			/^Error: ACK_4405_TARGET_MISMATCH$/u,
		);
	}
});

const ghcr = "ghcr.io/agoraio-extensions/agent-infra";
const image = (name, digest) => ({
	name,
	digest,
	source: `${ghcr}/${name}@${digest}`,
});
const app = new Map(
	[
		"web",
		"platform-api",
		"platform-worker",
		"enterprise-directory-sync",
		"agent-runtime-host",
	].map((name) => [name, image(name, newDigest)]),
);
const codex = new Map([
	["agent-runtime-codex", image("agent-runtime-codex", codeDigest)],
]);

function releaseObjects(runtimeDigest = oldDigest) {
	return [
		["agent-infra-web", "web", "web"],
		["agent-infra-api", "platform-api", "platform-api"],
		["agent-infra-worker", "platform-worker", "platform-worker"],
		["agent-infra-directory", "directory", "enterprise-directory-sync"],
	].map(([name, container, published]) => ({
		kind: "Deployment",
		metadata: { name },
		spec: {
			template: {
				spec: {
					containers: [
						{
							name: container,
							image: app.get(published).source,
							env:
								container === "platform-worker"
									? [
											{
												name: "AGENT_INFRA_RUNTIME_IMAGE_REPOSITORY",
												value: ghcr + "/agent-runtime-host",
											},
											{
												name: "AGENT_INFRA_RUNTIME_IMAGE_DIGEST",
												value: runtimeDigest,
											},
											{
												name: "AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE",
												value: codex.get("agent-runtime-codex").source,
											},
										]
									: [],
						},
					],
				},
			},
		},
	}));
}

test("the repair digest, live Platform images and independent Codex binding match the official image set", () => {
	const values = { repair: { runtimeHostDigest: newDigest } };
	const deployed = releaseObjects();
	assert.equal(
		assertMaintenanceImages(values, app, codex, deployed, deployed)
			.runtimeDigest,
		oldDigest,
	);
	assert.throws(
		() =>
			assertMaintenanceImages(
				{ repair: { runtimeHostDigest: oldDigest } },
				app,
				codex,
				deployed,
				deployed,
			),
		/RUNTIME_IMAGE_MISMATCH/u,
	);
	const drifted = structuredClone(deployed);
	drifted[2].spec.template.spec.containers[0].image = image(
		"platform-worker",
		oldDigest,
	).source;
	assert.throws(
		() => assertMaintenanceImages(values, app, codex, deployed, drifted),
		/APP_IMAGE_MISMATCH/u,
	);
	assert.throws(
		() =>
			assertMaintenanceImages(
				values,
				app,
				new Map([
					["agent-runtime-codex", image("agent-runtime-codex", oldDigest)],
				]),
				deployed,
				deployed,
			),
		/CODEX_IMAGE_MISMATCH/u,
	);
});

test("private values cannot escape through render or stale-repair errors", () => {
	const secret = {
		kind: "Secret",
		metadata: { name: "private" },
		data: { key: "synthetic-private-marker" },
	};
	const render = (objects) =>
		objects.map((object) => JSON.stringify(object)).join("\n---\n");
	const original = render([...releaseObjects(), secret]);
	const changed = releaseObjects(newDigest);
	assert.doesNotThrow(() =>
		assertSingleFieldRender(
			original,
			render([...changed, secret]),
			oldDigest,
			newDigest,
		),
	);
	assert.throws(
		() =>
			assertSingleFieldRender(
				original,
				render([...changed, { ...secret, data: {} }]),
				oldDigest,
				newDigest,
			),
		{
			message: "ACK_4405_RENDER_DRIFT",
		},
	);
	assert.throws(
		() =>
			assertSingleFieldRender(
				original,
				render([...changed, secret]),
				codeDigest,
				newDigest,
			),
		{
			message: "ACK_4405_STALE_REPAIR",
		},
	);
});

test("the original Helm history supplies the chart and private files stay in its temporary directory", (t) => {
	const directory = mkdtempSync(join(tmpdir(), "ack-4405-chart-test-"));
	t.after(() => rmSync(directory, { force: true, recursive: true }));
	const chart = {
		metadata: { name: "agent-infra-ack", apiVersion: "v2", version: "0.1.0" },
		values: { enabled: true },
		templates: [
			{
				name: "templates/original.yaml",
				data: Buffer.from("original Helm template").toString("base64"),
			},
		],
		files: [],
	};
	writeStoredChart(chart, directory);
	assert.equal(
		readFileSync(join(directory, "templates/original.yaml"), "utf8"),
		"original Helm template",
	);
	assert.throws(
		() =>
			writeStoredChart(
				{
					...chart,
					templates: [{ name: "templates/../../escape.yaml", data: "" }],
				},
				join(directory, "invalid"),
			),
		{ message: "ACK_4405_ORIGINAL_CHART_INVALID" },
	);
});
