import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { parseAllDocuments } from "yaml";

const refField = "personalRelayKeyMetadataSecretRef";
const reference = { name: "fixture-relay-metadata", key: "provider-read-key" };
const mountPath = "/var/run/agent-infra/personal-relay-key";
const volumeName = "personal-relay-key-metadata";

function render(reference) {
	const args = [
		"template",
		"agent-infra",
		"deploy/ack/chart",
		"-n",
		"agent-infra",
		"--set",
		"migrations.enabled=true",
		"--set",
		"platformApi.connectionCallbackAuthSecretRef.name=fixture-callback-auth",
		"--set",
		"platformApi.connectionCallbackAuthSecretRef.key=callback.auth",
	];
	if (reference !== undefined)
		args.push("--set-json", `${refField}=${JSON.stringify(reference)}`);
	return spawnSync("helm", args, { encoding: "utf8" });
}

function renderedResources(reference) {
	const result = render(reference);
	assert.equal(result.status, 0, result.stderr);
	return parseAllDocuments(result.stdout)
		.map((doc) => doc.toJSON())
		.filter(Boolean);
}

function projections(resources) {
	return resources.flatMap((resource) => {
		const pod =
			resource.spec?.jobTemplate?.spec?.template?.spec ??
			resource.spec?.template?.spec ??
			resource.spec;
		return (pod?.volumes ?? [])
			.filter(
				(item) =>
					item.name === volumeName ||
					item.secret?.secretName === reference.name,
			)
			.map((volume) => ({
				workload: resource.metadata.name,
				volume,
				consumers: [
					...(pod.initContainers ?? []),
					...(pod.containers ?? []),
					...(pod.ephemeralContainers ?? []),
				].flatMap((container) =>
					(container.volumeMounts ?? [])
						.filter((mount) => mount.name === volume.name)
						.map((mount) => [container.name, mount]),
				),
			}));
	});
}

test("ACK projects one pre-existing Relay metadata key only to API and Worker", () => {
	const resources = renderedResources(reference);
	const mounted = projections(resources);
	const mount = { name: volumeName, mountPath, readOnly: true };
	const volume = {
		name: volumeName,
		secret: {
			secretName: reference.name,
			defaultMode: 0o440,
			items: [{ key: reference.key, path: "metadata-read-key" }],
		},
	};
	assert.deepEqual(mounted, [
		{
			workload: "agent-infra-api",
			volume,
			consumers: [["platform-api", mount]],
		},
		{
			workload: "agent-infra-worker",
			volume,
			consumers: [["platform-worker", mount]],
		},
	]);
	assert.deepEqual(
		resources.filter((resource) => resource.kind === "Secret"),
		renderedResources().filter((resource) => resource.kind === "Secret"),
	);
});

test("ACK skips the Relay metadata credential by default", () => {
	assert.deepEqual(projections(renderedResources()), []);
});

test("ACK rejects incomplete Relay metadata Secret references", () => {
	for (const invalid of [
		{},
		{ name: reference.name },
		{ key: reference.key },
		{ name: reference.name, key: "" },
	]) {
		const result = render(invalid);
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, /personalRelayKeyMetadataSecretRef/u);
	}
});
