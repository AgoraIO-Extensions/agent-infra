import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { writerIdentity } from "../deploy/ack/external-service-acceptance/bootstrap.ts";
import {
	type Declaration,
	declaredObjects,
} from "../deploy/ack/external-service-acceptance/objects.ts";

// The isolated API Server fixture installs generated admission and RBAC
// under this synthetic identity. All requests against it are server dry-runs.
// biome-ignore lint/suspicious/noUndeclaredEnvVars: Standalone Node test, outside Turborepo tasks.
const apiServer = process.env.ACK_4438_TEST_APISERVER;

type PodSpec = {
	readinessGates?: { conditionType: string }[];
	containers: [
		{
			securityContext: { appArmorProfile?: { type: string } };
		},
	];
	volumes: [{ configMap: { items: [{ mode?: number }] } }];
};

function dryRun(manifest: Declaration) {
	assert.match(apiServer ?? "", /^https:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u);
	const result = spawnSync(
		"kubectl",
		[
			"--kubeconfig=/dev/null",
			`--server=${apiServer}`,
			"--insecure-skip-tls-verify",
			"--token=offline-fixture-auth",
			`--as=${writerIdentity("10", "20")}`,
			"--request-timeout=10s",
			"create",
			"--dry-run=server",
			"-f",
			"-",
			"-o",
			"json",
		],
		{ encoding: "utf8", input: JSON.stringify(manifest), timeout: 15_000 },
	);
	assert.ifError(result.error);
	return result;
}

test("the receiver API admits the reviewed declarations and rejects extra execution fields", {
	skip: apiServer
		? false
		: "requires the isolated Kubernetes API Server fixture",
}, async (t) => {
	const { objects } = declaredObjects();
	assert.equal(objects.length, 9);
	for (const object of objects) {
		const reviewed = dryRun(object);
		assert.equal(
			reviewed.status,
			0,
			`${object.kind}/${object.metadata.name}: ${reviewed.stderr}`,
		);
	}

	const deployments = objects.filter((object) => object.kind === "Deployment");
	assert.equal(deployments.length, 2);
	const variants: Record<string, (pod: PodSpec) => void> = {
		"explicit default container AppArmor": (pod) => {
			pod.containers[0].securityContext.appArmorProfile = {
				type: "RuntimeDefault",
			};
		},
		"unreviewed Pod readiness gate": (pod) => {
			pod.readinessGates = [{ conditionType: "fixture.example.test/Ready" }];
		},
		"explicit default ConfigMap item mode": (pod) => {
			pod.volumes[0].configMap.items[0].mode = 0o644;
		},
	};
	for (const deployment of deployments) {
		for (const [name, mutate] of Object.entries(variants)) {
			await t.test(`${deployment.metadata.name} rejects ${name}`, () => {
				const variant = structuredClone(deployment);
				const { template } = variant.spec as { template: { spec: PodSpec } };
				mutate(template.spec);
				const refused = dryRun(variant);
				assert.equal(refused.status, 1, refused.stderr);
				assert.match(
					refused.stderr,
					/Receiver object differs from the reviewed declaration/u,
				);
			});
		}
	}
});
