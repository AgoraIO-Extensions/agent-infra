import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import test from "node:test";
import { parseAllDocuments } from "yaml";

function render(...args) {
	return parseAllDocuments(
		execFileSync(
			"helm",
			[
				"template",
				"ops-test",
				"deploy/ack/chart",
				"--namespace",
				"ops-test",
				...args,
			],
			{ encoding: "utf8" },
		),
	)
		.map((document) => document.toJSON())
		.filter(Boolean);
}
test("each operations client mounts its own TLS identity", () => {
	const resources = render(
		"--set",
		"operations.enabled=true,operations.configurationSecret=ops-config,operations.prometheusTLSSecretPrefix=ops-client",
	);
	for (const component of ["api", "worker"]) {
		const deployment = resources.find(
			(r) =>
				r.kind === "Deployment" &&
				r.metadata.name === `agent-infra-${component}`,
		);
		const volume = deployment.spec.template.spec.volumes.find(
			(v) => v.name === "operations-configuration",
		);
		const [config, client] = volume.projected.sources;
		assert.equal(config.secret.name, "ops-config");
		assert.equal(client.secret.name, `ops-client-${component}`);
		assert.deepEqual(
			client.secret.items.map((item) => item.path),
			[
				"prometheus-tls/ca.crt",
				"prometheus-tls/tls.crt",
				"prometheus-tls/tls.key",
			],
		);
	}
});
test("operations cluster reads require explicit enablement and never grant API credentials", () => {
	const defaults = render();
	assert.equal(
		defaults.some(
			(resource) =>
				resource.kind === "ClusterRole" &&
				resource.metadata.name.includes("operations"),
		),
		false,
	);
	const enabled = render(
		"--set",
		"operations.enabled=true",
		"--set",
		"operations.configurationSecret=ops-config-v1",
		"--set",
		"operations.clusterReads=true",
	);
	const role = enabled.find(
		(resource) =>
			resource.kind === "ClusterRole" &&
			resource.metadata.name.includes("operations"),
	);
	assert.ok(role, "cluster reads should be explicitly rendered");
	const legacySuffix = createHash("sha256")
		.update("ops-test")
		.digest("hex")
		.slice(0, 12);
	assert.equal(role.metadata.name, `agent-infra-operations-${legacySuffix}`);
	assert.deepEqual(
		role.rules.map((rule) => [rule.apiGroups, rule.resources, rule.verbs]),
		[
			[[""], ["nodes"], ["get", "list"]],
			[["metrics.k8s.io"], ["nodes"], ["get", "list"]],
			[["eci.alibabacloud.com"], ["imagecaches"], ["get", "list"]],
		],
	);
	const binding = enabled.find(
		(resource) =>
			resource.kind === "ClusterRoleBinding" &&
			resource.roleRef.name === role.metadata.name,
	);
	assert.deepEqual(binding.subjects, [
		{
			kind: "ServiceAccount",
			name: "agent-infra-worker",
			namespace: "ops-test",
		},
	]);
	for (const name of ["agent-infra-api", "agent-infra-worker"]) {
		const pod = enabled.find(
			(resource) =>
				resource.kind === "Deployment" && resource.metadata.name === name,
		).spec.template.spec;
		assert.equal(
			pod.volumes.find((volume) => volume.name === "operations-configuration")
				.secret.secretName,
			"ops-config-v1",
		);
		assert.equal(
			pod.containers[0].env.find(
				(entry) => entry.name === "AGENT_INFRA_OPERATIONS_CONFIG_FILE",
			).value,
			"/var/run/agent-infra/operations/configuration.json",
		);
		if (name === "agent-infra-api")
			assert.equal(pod.automountServiceAccountToken, false);
	}
});

test("preview operations cluster roles belong to the release namespace", () => {
	const namespace = "agent-infra-preview-p1";
	const resources = render(
		"--namespace",
		namespace,
		"--set",
		"operations.namespacePrefixedRoleName=true",
		"--set",
		"operations.enabled=true,operations.clusterReads=true,operations.configurationSecret=ops-config",
	);
	const name = `${namespace}-operations`;
	const roles = resources.filter((resource) => resource.kind === "ClusterRole");
	const bindings = resources.filter(
		(resource) => resource.kind === "ClusterRoleBinding",
	);
	assert.deepEqual(
		roles.map((role) => role.metadata.name),
		[name],
	);
	assert.deepEqual(
		bindings.map((binding) => binding.metadata.name),
		[name],
	);
	const [binding] = bindings;
	assert.deepEqual(binding?.roleRef, {
		apiGroup: "rbac.authorization.k8s.io",
		kind: "ClusterRole",
		name,
	});
	assert.deepEqual(binding?.subjects, [
		{ kind: "ServiceAccount", name: "agent-infra-worker", namespace },
	]);
});
