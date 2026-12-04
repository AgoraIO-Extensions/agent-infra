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
