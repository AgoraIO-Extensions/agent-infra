import assert from "node:assert/strict";
import { test } from "node:test";
import { bootstrapPreviewRegistryPull } from "../deploy/ack/preview-registry-bootstrap.ts";

const target = {
	namespace: "agent-infra-preview-p2",
	release: "agent-infra",
	name: "registry-pull",
};
const type = "kubernetes.io/dockerconfigjson";
const owned = [type, "Helm", target.release, target.namespace].join("|");
const document = {
	apiVersion: "v1",
	kind: "Secret",
	type,
	metadata: {
		name: target.name,
		labels: { "app.kubernetes.io/managed-by": "Helm" },
	},
	data: { ".dockerconfigjson": "dGVzdA==" },
};

test("the install creates a pull Secret from exactly the rendered preview object before any Helm jobs use it", () => {
	let state = "";
	const calls = [];
	bootstrapPreviewRegistryPull(target, [document], (args, bytes) => {
		calls.push(args[0]);
		assert.ok(args.includes(target.namespace));
		if (args[0] === "get") return state;
		assert.equal(args[0], "create");
		const secret = JSON.parse(bytes);
		assert.equal(secret.metadata.namespace, target.namespace);
		assert.equal(
			secret.metadata.annotations["meta.helm.sh/release-namespace"],
			target.namespace,
		);
		assert.equal(
			secret.data[".dockerconfigjson"],
			document.data[".dockerconfigjson"],
		);
		state = owned;
		throw Error("simulated lost response after create");
	});
	assert.deepEqual(calls, ["get", "create", "get"]);
});

test("a misowned pull Secret deployment cannot replace another namespace's input", () => {
	assert.throws(
		() =>
			bootstrapPreviewRegistryPull(target, [document], (args) => {
				assert.equal(args[0], "get");
				return [type, "Helm", target.release, "agent-infra-preview-p3"].join(
					"|",
				);
			}),
		/PREVIEW_REGISTRY_BOOTSTRAP_OWNERSHIP_INVALID/,
	);
	assert.throws(
		() =>
			bootstrapPreviewRegistryPull(
				target,
				[
					{
						...document,
						metadata: { ...document.metadata, namespace: "agent-infra" },
					},
				],
				() => "",
			),
		/PREVIEW_REGISTRY_BOOTSTRAP_INPUT_INVALID/,
	);
});

test("each configured preview slot reads its own declared pull Secret", () => {
	for (const slot of ["p1", "p2", "p3", "p4", "p5"]) {
		const namespace = `agent-infra-preview-${slot}`;
		const name = `fixture-pull-${slot}`;
		const calls = [];
		bootstrapPreviewRegistryPull(
			{ ...target, namespace, name },
			[{ ...document, metadata: { ...document.metadata, name } }],
			(args) => {
				calls.push(args);
				return [type, "Helm", target.release, namespace].join("|");
			},
		);
		assert.equal(calls.length, 1);
		assert.deepEqual(calls[0].slice(0, 5), [
			"get",
			"secret",
			name,
			"-n",
			namespace,
		]);
	}
});

test("preview ownership stays in the selected slot even if the target contains a history namespace", () => {
	const targetWithHistory = {
		...target,
		helmHistoryNamespace: "other-history",
	};
	const calls = [];
	bootstrapPreviewRegistryPull(targetWithHistory, [document], (args) => {
		calls.push(args[0]);
		return owned;
	});
	assert.deepEqual(calls, ["get"]);
});

test("preview passes a failed Kubernetes read to its existing deployment error handler", () => {
	const failure = Object.assign(new Error("kubectl get failed"), {
		stderr: "synthetic command output",
	});
	assert.throws(
		() =>
			bootstrapPreviewRegistryPull(target, [document], () => {
				throw failure;
			}),
		(error) => error === failure,
	);
});

test("preview rejects other namespaces, releases and conflicting rendered ownership", () => {
	for (const invalid of [
		{ ...target, namespace: "agent-infra-preview-p6" },
		{ ...target, namespace: "other-preview-p1" },
		{ ...target, release: "other-release" },
	]) {
		assert.throws(
			() =>
				bootstrapPreviewRegistryPull(invalid, [document], () =>
					assert.fail("unexpected API call"),
				),
			{
				message: "PREVIEW_REGISTRY_BOOTSTRAP_INPUT_INVALID",
			},
		);
	}
	const calls = [];
	assert.throws(
		() =>
			bootstrapPreviewRegistryPull(
				target,
				[
					{
						...document,
						metadata: {
							...document.metadata,
							annotations: { "meta.helm.sh/release-name": "other-release" },
						},
					},
				],
				(args) => {
					calls.push(args[0]);
					return "";
				},
			),
		{ message: "PREVIEW_REGISTRY_BOOTSTRAP_INPUT_INVALID" },
	);
	assert.deepEqual(calls, ["get"]);
});
