import assert from "node:assert/strict";
import { test } from "node:test";
import { bootstrapRegistryPull } from "../deploy/ack/registry-bootstrap.ts";

const type = "kubernetes.io/dockerconfigjson";
const lane = {
	namespace: "workloads",
	release: "test-release",
	images: { pullPrefix: "registry.example.test/team", pullSecret: "node-pull" },
};
const renderedSecret = {
	apiVersion: "v1",
	kind: "Secret",
	type,
	metadata: {
		name: "node-pull",
		labels: { "app.kubernetes.io/managed-by": "Helm" },
		annotations: { "helm.sh/resource-policy": "keep" },
	},
	data: { ".dockerconfigjson": Buffer.from('{"auths":{}}').toString("base64") },
};

test("bootstrap uses the workload namespace and the configured Helm history owner", () => {
	let owner = "";
	const calls = [];
	const target = { ...lane, helmHistoryNamespace: "release-history" };
	const kube = (args, input) => {
		calls.push({ args, input });
		if (args[0] === "get") return owner;
		owner = `${type}|Helm|test-release|release-history`;
		return "secret/node-pull";
	};
	bootstrapRegistryPull(target, [renderedSecret], kube);
	bootstrapRegistryPull(target, [renderedSecret], kube);
	assert.deepEqual(
		calls.map(({ args }) => args[0]),
		["get", "create", "get", "get"],
	);
	for (const { args } of calls)
		assert.equal(args[args.indexOf("-n") + 1], "workloads");
	assert.deepEqual(JSON.parse(calls[1].input), {
		...renderedSecret,
		metadata: {
			...renderedSecret.metadata,
			namespace: "workloads",
			annotations: {
				"helm.sh/resource-policy": "keep",
				"meta.helm.sh/release-name": "test-release",
				"meta.helm.sh/release-namespace": "release-history",
			},
		},
	});
});

test("a lane with no registry prefix never reads or writes a pull Secret", () => {
	for (const images of [
		undefined,
		{},
		{ pullPrefix: "", pullSecret: "node-pull" },
	]) {
		bootstrapRegistryPull({ ...lane, images }, [], () =>
			assert.fail("unexpected API call"),
		);
	}
});

test("a lost create response can be recovered when the exact same-namespace owner is read back", () => {
	let owner = "";
	const calls = [];
	const kube = (args, input) => {
		calls.push(args[0]);
		if (args[0] === "get") return owner;
		const secret = JSON.parse(input);
		owner = [
			secret.type,
			secret.metadata.labels["app.kubernetes.io/managed-by"],
			secret.metadata.annotations["meta.helm.sh/release-name"],
			secret.metadata.annotations["meta.helm.sh/release-namespace"],
		].join("|");
		throw new Error("lost API response");
	};
	bootstrapRegistryPull(lane, [renderedSecret], kube);
	bootstrapRegistryPull(lane, [renderedSecret], kube);
	assert.equal(owner, `${type}|Helm|test-release|workloads`);
	assert.deepEqual(calls, ["get", "create", "get", "get"]);
});

test("an invalid rendered declaration never causes a write", () => {
	for (const documents of [
		[],
		[renderedSecret, renderedSecret],
		[{ ...renderedSecret, type: "Opaque" }],
		[
			{
				...renderedSecret,
				metadata: { ...renderedSecret.metadata, namespace: "somewhere-else" },
			},
		],
		[
			{
				...renderedSecret,
				metadata: { ...renderedSecret.metadata, labels: {} },
			},
		],
		[{ ...renderedSecret, data: {} }],
		[
			{
				...renderedSecret,
				metadata: { ...renderedSecret.metadata, annotations: "invalid" },
			},
		],
	]) {
		assert.throws(
			() =>
				bootstrapRegistryPull(lane, documents, (args) => {
					assert.equal(args[0], "get");
					return "";
				}),
			{ message: "REGISTRY_BOOTSTRAP_INPUT_INVALID" },
		);
	}
});

test("a split target rejects a Secret owned by the workload namespace or another release", () => {
	const target = { ...lane, helmHistoryNamespace: "release-history" };
	for (const owner of [
		`${type}|Helm|test-release|workloads`,
		`${type}|Helm|different-release|release-history`,
	]) {
		const calls = [];
		assert.throws(
			() =>
				bootstrapRegistryPull(target, [renderedSecret], (args) => {
					calls.push(args[0]);
					return owner;
				}),
			{ message: "REGISTRY_BOOTSTRAP_OWNERSHIP_MISMATCH" },
		);
		assert.deepEqual(calls, ["get"]);
	}
});

test("an unreadable Secret stops bootstrap without exposing command output", () => {
	const calls = [];
	assert.throws(
		() =>
			bootstrapRegistryPull(lane, [renderedSecret], (args) => {
				calls.push(args[0]);
				throw new Error("detail from command output");
			}),
		{ message: "REGISTRY_BOOTSTRAP_READ_FAILED" },
	);
	assert.deepEqual(calls, ["get"]);
});

test("the readback must confirm ownership whether or not the create was acknowledged", () => {
	for (const acknowledged of [true, false]) {
		const calls = [];
		assert.throws(
			() =>
				bootstrapRegistryPull(lane, [renderedSecret], (args) => {
					calls.push(args[0]);
					if (args[0] === "get") return "";
					if (!acknowledged) throw new Error("create rejected");
					return "secret/node-pull";
				}),
			{
				message: acknowledged
					? "REGISTRY_BOOTSTRAP_READBACK_FAILED"
					: "REGISTRY_BOOTSTRAP_CREATE_FAILED",
			},
		);
		assert.deepEqual(calls, ["get", "create", "get"]);
	}
});

test("the readback rejects foreign ownership after a create attempt", () => {
	const calls = [];
	assert.throws(
		() =>
			bootstrapRegistryPull(lane, [renderedSecret], (args) => {
				calls.push(args[0]);
				return calls.length === 3 ? `${type}|Helm|other-release|workloads` : "";
			}),
		{ message: "REGISTRY_BOOTSTRAP_OWNERSHIP_MISMATCH" },
	);
	assert.deepEqual(calls, ["get", "create", "get"]);
});
