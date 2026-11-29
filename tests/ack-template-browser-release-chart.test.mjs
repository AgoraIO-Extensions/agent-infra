import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { parseAllDocuments } from "yaml";

const encode = (text) => Buffer.from(text).toString("base64");

const release = {
	version: "v1.0.0",
	source: {
		repository: "AgoraIO-Extensions/agent-infra",
		sha: "a".repeat(40),
		releaseRun: 123,
		attempt: 2,
	},
	manifests: {
		"templates-amd64": {
			schemaVersion: 1,
			platform: "linux/amd64",
			commitSha: "a".repeat(40),
			images: {},
		},
	},
};

function renderedObjects(values) {
	const rendered = execFileSync(
		"helm",
		[
			"template",
			"agent-infra",
			join(import.meta.dirname, "../deploy/ack/chart"),
			"-f",
			"-",
		],
		{ input: JSON.stringify(values), encoding: "utf8" },
	);
	return parseAllDocuments(rendered).map((doc) => doc.toJSON());
}

test("mounts the same browser acceptance bytes and independent publication in both read-only roles", () => {
	const files = {
		"browser-conformance-adoption.json": encode('{"schemaVersion":1}\n'),
		"browser-conformance-receipt.json": encode('{"schemaVersion":2}\n'),
	};
	const values = {
		deploymentRelease: release,
		configuration: {
			enabled: true,
			api: {
				"configuration.mjs": encode("export const role='api'"),
				"api-only.json": encode("{}"),
				...files,
			},
			worker: { "configuration.mjs": encode("export const role='worker'") },
		},
	};
	const objects = renderedObjects(values);
	for (const role of ["api", "worker"]) {
		const pod = objects.find(
			(obj) =>
				obj.kind === "Deployment" &&
				obj.metadata.name === `agent-infra-${role}`,
		).spec.template.spec;
		const name = `${role}-configuration`;
		const mounts = pod.containers
			.find((item) => item.name === `platform-${role}`)
			.volumeMounts.filter((item) => item.name === name);
		const mount = mounts.find((item) => !item.subPath);
		assert.equal(
			mount.mountPath,
			role === "worker" ? "/var/run/agent-infra/deployment" : "/app/deployment",
		);
		assert.equal(mount.readOnly, true);
		const secretName = pod.volumes.find((item) => item.name === name).secret
			.secretName;
		const secret = objects.find(
			(obj) => obj.kind === "Secret" && obj.metadata.name === secretName,
		);
		for (const [file, bytes] of Object.entries(files))
			assert.equal(secret.data[file], bytes, `${role}: ${file}`);
		assert.deepEqual(
			JSON.parse(
				Buffer.from(
					secret.data["browser-deployment-release.json"],
					"base64",
				).toString("utf8"),
			),
			release,
		);
		if (role === "worker")
			assert.equal(secret.data["api-only.json"], undefined);
	}
});

test("only the candidate Worker role receives the independent release before its first receipt", () => {
	const candidate = "browser-conformance-candidate.json";
	for (const role of ["api", "worker"]) {
		const values = {
			deploymentRelease: release,
			configuration: {
				enabled: true,
				api: { "configuration.mjs": encode("export const role='api'") },
				worker: { "configuration.mjs": encode("export const role='worker'") },
			},
		};
		values.configuration[role][candidate] = encode('{"schemaVersion":1}');
		const secrets = renderedObjects(values).filter(
			(item) => item.kind === "Secret" && item.data?.["configuration.mjs"],
		);
		const withRelease = secrets.filter(
			(item) => item.data["browser-deployment-release.json"],
		);
		if (role === "api") assert.equal(withRelease.length, 0);
		else {
			assert.equal(withRelease.length, 1);
			assert.equal(
				withRelease[0].data["configuration.mjs"],
				values.configuration.worker["configuration.mjs"],
			);
			assert.deepEqual(
				JSON.parse(
					Buffer.from(
						withRelease[0].data["browser-deployment-release.json"],
						"base64",
					).toString("utf8"),
				),
				release,
			);
		}
	}
});
