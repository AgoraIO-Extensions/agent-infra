import assert from "node:assert/strict";
import test from "node:test";
import { parseAllDocuments } from "yaml";
import {
	checkExistingInputs,
	requiredInputs,
} from "../deploy/ack/bootstrap-inputs.ts";
import { compareChartManifestsV1 } from "../deploy/ack/compare-chart.ts";
import { productionChartValues } from "./fixtures/ack-chart-values.ts";
import { renderAckChart } from "./support/ack-chart.ts";

const workload = "fixture-workload";
const history = "fixture-helm-history";
const fixedDirectory = "/run/agent-infra/connections/history";
const bundle = {
	configMapName: "receipt-bundle.v1",
	contentDigest:
		"94fd9dec72d607664ef15a3950932ba09168ea4c314967c95c53c03c892efeec",
};
const values = { ...productionChartValues(), workloadNamespace: workload };
const apiDeployment = `apps/v1/Deployment/${workload}/agent-infra-api`;

function render(overrides: Record<string, unknown> = {}) {
	const result = renderAckChart({ ...values, ...overrides }, history);
	assert.equal(result.status, 0, result.stderr);
	return result.stdout;
}

function apiPod(manifest: string) {
	for (const document of parseAllDocuments(manifest)) {
		assert.equal(document.errors.length, 0);
		const resource = document.toJSON();
		if (
			resource?.kind === "Deployment" &&
			resource.metadata.name === "agent-infra-api"
		)
			return resource.spec.template.spec;
	}
	assert.fail("expected the API Deployment");
}

test("the receipt bundle mounts regular files only in API and rolls only the API Deployment", () => {
	const baseline = render();
	assert.equal(
		render({ connectionHistoricalRevocationReceiptBundle: null }),
		baseline,
	);
	assert.doesNotMatch(
		baseline,
		/connection-historical-receipt-|\/connections\/history/u,
	);

	const enabled = render({
		connectionHistoricalRevocationReceiptBundle: bundle,
	});
	assert.deepEqual(compareChartManifestsV1(baseline, enabled).changed, [
		apiDeployment,
	]);
	const pod = apiPod(enabled);
	const init = pod.initContainers.find(
		({ name }) => name === "connection-historical-receipt-bundle",
	);
	const api = pod.containers.find(({ name }) => name === "platform-api");
	assert.ok(init && api);
	assert.equal(init.image, api.image);
	assert.equal(pod.securityContext.runAsUser, 1000);
	assert.equal(pod.automountServiceAccountToken, false);
	assert.equal(init.securityContext.readOnlyRootFilesystem, true);
	assert.equal(init.securityContext.allowPrivilegeEscalation, false);
	assert.deepEqual(init.command, [
		"node",
		"/app/dist/connection-historical-revocation-bundle.mjs",
	]);
	assert.deepEqual(init.env, [
		{ name: "HISTORICAL_RECEIPT_BUNDLE_DIGEST", value: bundle.contentDigest },
	]);
	const [source, output] = init.volumeMounts;
	assert.equal(source.readOnly, true);
	assert.equal(output.readOnly, undefined);
	assert.deepEqual(init.args, [
		"materialize",
		source.mountPath,
		output.mountPath,
		"$(HISTORICAL_RECEIPT_BUNDLE_DIGEST)",
	]);
	assert.deepEqual(
		pod.volumes.find(({ name }) => name === source.name),
		{
			name: source.name,
			configMap: { name: bundle.configMapName, defaultMode: 292 },
		},
	);
	assert.deepEqual(
		pod.volumes.find(({ name }) => name === output.name).emptyDir,
		{},
	);
	assert.deepEqual(
		api.volumeMounts.find(({ mountPath }) => mountPath === fixedDirectory),
		{
			name: output.name,
			mountPath: fixedDirectory,
			subPath: "history",
			readOnly: true,
		},
	);
	for (const container of [...pod.containers, ...pod.initContainers].filter(
		(container) => container !== init,
	)) {
		assert.ok(
			(container.volumeMounts ?? []).every(({ name }) => name !== source.name),
		);
	}
	assert.deepEqual(
		api.env,
		apiPod(baseline).containers.find(({ name }) => name === "platform-api").env,
	);
	for (const next of [
		{ ...bundle, configMapName: "receipt-bundle.v2" },
		{ ...bundle, contentDigest: "b".repeat(64) },
	]) {
		const nextManifest = render({
			connectionHistoricalRevocationReceiptBundle: next,
		});
		assert.deepEqual(compareChartManifestsV1(enabled, nextManifest).changed, [
			apiDeployment,
		]);
		assert.notDeepEqual(apiPod(enabled), apiPod(nextManifest));
	}
});

test("Helm accepts only null or a complete, closed receipt reference", () => {
	for (const invalid of [
		"bundle",
		false,
		[],
		{},
		{ configMapName: bundle.configMapName },
		{ contentDigest: bundle.contentDigest },
		{ ...bundle, data: { "receipt.jws": "e30.e30.YQ" } },
		{ ...bundle, path: "/tmp/history" },
		{ ...bundle, url: "https://fixture.invalid/bundle" },
		{ ...bundle, image: "fixture.invalid/image" },
		{ ...bundle, namespace: "other-namespace" },
		...["", "a..b", "a.-b", "Bad", "a_b", "a/b", "a".repeat(254)].map(
			(configMapName) => ({ ...bundle, configMapName }),
		),
		...[
			"",
			"a".repeat(63),
			"a".repeat(65),
			"A".repeat(64),
			"g".repeat(64),
			`${bundle.contentDigest}\n`,
			1,
		].map((contentDigest) => ({ ...bundle, contentDigest })),
	]) {
		const result = renderAckChart(
			{ ...values, connectionHistoricalRevocationReceiptBundle: invalid },
			history,
		);
		assert.notEqual(result.status, 0, JSON.stringify(invalid));
		assert.match(result.stderr, /connectionHistoricalRevocationReceiptBundle/u);
	}
});

test("preflight reads the chart bundle by name in the workload namespace", () => {
	const manifest = render({
		connectionHistoricalRevocationReceiptBundle: bundle,
	});
	const dependencies = requiredInputs(manifest, history);
	assert.ok(dependencies.length > 0);
	assert.ok(dependencies.every(({ name }) => name !== bundle.configMapName));
	const data = {
		"chr-00000000-0000-4000-8000-000000000001.jws": "e30.e30.YQ",
		"chr-00000000-0000-4000-8000-000000000002.jws": "e30.e30.Yg",
	};
	const object = {
		kind: "ConfigMap",
		metadata: { namespace: workload, name: bundle.configMapName },
		immutable: true,
		data,
	};
	function readback(observed: unknown) {
		return checkExistingInputs(
			manifest,
			(args) => {
				const [flag, namespace, command, kind, name, output, format] = args;
				assert.deepEqual(
					[flag, command, output, format],
					["-n", "get", "-o", "json"],
				);
				if (name === bundle.configMapName) {
					assert.deepEqual([namespace, kind], [workload, "ConfigMap"]);
					return observed === undefined ? "" : JSON.stringify(observed);
				}
				const ordinary = dependencies.find(
					(item) =>
						item.kind === kind &&
						item.name === name &&
						(item.namespace ?? history) === namespace,
				);
				assert.ok(ordinary);
				return JSON.stringify({
					kind,
					metadata: { namespace, name },
					data: Object.fromEntries(
						[...ordinary.keys].map((key) => [key, "fixture"]),
					),
				});
			},
			history,
		);
	}
	const receipt = readback(object);
	assert.equal(receipt.objectCount, dependencies.length + 1);
	assert.doesNotMatch(JSON.stringify(receipt), /e30\.e30\.Y[Qg]/u);
	for (const invalid of [
		undefined,
		{ ...object, metadata: { ...object.metadata, namespace: history } },
		{ ...object, immutable: false },
		{ ...object, data: {} },
	])
		assert.throws(() => readback(invalid));
});
