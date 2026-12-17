import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";
import { productionWorkloadRenderFlags } from "../deploy/ack/production-workload-adoption.ts";
import { productionChartValues } from "./fixtures/ack-chart-values.ts";

const ack = fileURLToPath(new URL("../deploy/ack/", import.meta.url));
const chart = join(ack, "chart");
const sourceSha = "a".repeat(40);
const namespaceUid = "00000000-0000-4000-8000-000000000001";
const tokenSecret = "fixture-ordinary-directory-token";
const companion = Buffer.from(
	"export const fixtureWorkerCompanion = true;",
).toString("base64");
const targetFlags = [
	"--set-string",
	"workloadNamespace=agent-infra",
	"--set-json",
	"publicationAdminIngress=null",
];

test("production pending rendering keeps ordinary readback TLS with an unmeasured App companion", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "production-pending-render-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const paths = [
		"values-prod.yaml",
		"values-generic-chart-prod.yaml",
		"generated.json",
		"worker-companion.json",
	].map((name) => join(dir, name));
	const [environment, generic, generated, worker] = paths;
	const values = productionChartValues();
	writeFileSync(
		environment,
		JSON.stringify({
			...values,
			ordinaryProductionReadback: { enabled: false },
			publicationAdminIngress: {
				publicationIds: ["fixture-codex-id"],
				sourceNetwork: { address: "192.0.2.0", prefixLength: 24 },
			},
			automaticTemplatePublication: {
				enabled: true,
				origin: "https://agent-infra-template-publication.agent-infra.svc",
				secretRef: {
					name: "fixture-publication-authority",
					key: "publications.json",
				},
				clusterTLS: {
					deployerPort: true,
					caConfigMapName: "fixture-publication-ca",
					serverSecretName: "fixture-publication-server",
				},
			},
		}),
	);
	writeFileSync(
		generic,
		[
			"ordinaryProductionReadback:",
			"  <<: {enabled: true}",
			`  namespaceUid: ${namespaceUid}`,
			`  directoryTokenSecretName: ${tokenSecret}`,
		].join("\n"),
	);
	const generatedValues = {
		deploymentRelease: {
			source: { repository: "AgoraIO-Extensions/agent-infra", sha: sourceSha },
		},
	};
	writeFileSync(generated, JSON.stringify(generatedValues));
	const workerValues = {
		configuration: { worker: { "template-publication.mjs": companion } },
		automaticTemplatePublication: {
			publicationIds: { codex: "fixture-codex-id" },
		},
	};
	writeFileSync(worker, JSON.stringify(workerValues));

	function helm(flags: string[]) {
		return spawnSync(
			"helm",
			[
				"template",
				"agent-infra",
				chart,
				"-n",
				"agent-infra-helm-history",
				"--kube-version",
				"1.36.1",
				...paths.flatMap((file) => ["-f", file]),
				...flags,
			],
			{ encoding: "utf8" },
		);
	}
	function decision(expected: string) {
		const result = spawnSync(
			process.execPath,
			[join(ack, "production-pending-render.ts"), ...paths],
			{
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stdout.trim(), expected);
	}

	const previous = helm(productionWorkloadRenderFlags(false));
	assert.equal(previous.status, 1);
	assert.match(
		previous.stderr,
		/ordinaryProductionReadback requires the production release and publication deployer TLS port/u,
	);
	const measuredCatalog = helm(targetFlags);
	assert.equal(measuredCatalog.status, 1);
	assert.match(
		measuredCatalog.stderr,
		/needs the current API validation receipt for codex/u,
	);

	decision("enabled");
	const pendingFlags = productionWorkloadRenderFlags(true);
	const pending = helm(pendingFlags);
	assert.equal(pending.status, 0, pending.stderr);
	const objects = parseAllDocuments(pending.stdout).map((entry) =>
		entry.toJS(),
	);
	const service = objects.find(
		(entry) =>
			entry?.kind === "Service" &&
			entry.metadata.name === "agent-infra-template-publication",
	);
	assert.deepEqual(
		service.spec.ports.map(({ port }: { port: number }) => port),
		[443, 4443],
	);
	const api = objects.find(
		(entry) =>
			entry?.kind === "Deployment" && entry.metadata.name === "agent-infra-api",
	);
	const volumes = api.spec.template.spec.volumes;
	assert.equal(
		volumes.find(({ name }: { name: string }) => name === "publication-ca")
			.configMap.name,
		"fixture-publication-ca",
	);
	assert.equal(
		volumes.find(({ name }: { name: string }) => name === "publication-server")
			.secret.secretName,
		"fixture-publication-server",
	);
	assert.equal(
		volumes.find(
			({ name }: { name: string }) =>
				name === "ordinary-readback-directory-token",
		).secret.secretName,
		tokenSecret,
	);
	assert.equal(
		volumes.find(
			({ name }: { name: string }) => name === "template-publication",
		).secret.secretName,
		"fixture-publication-authority",
	);
	assert.ok(
		objects.some(
			(entry) =>
				entry?.kind === "Secret" &&
				entry.data?.["template-publication.mjs"] === companion,
		),
	);
	assert.equal(
		objects.some(
			(entry) =>
				entry?.kind === "Ingress" &&
				entry.metadata.name === "agent-infra-publication-admin",
		),
		false,
	);
	assert.match(pending.stdout, /AGENT_INFRA_ORDINARY_READBACK_SOURCE_SHA/u);
	assert.doesNotMatch(pending.stdout, /fixture-codex-id/u);

	writeFileSync(
		generated,
		JSON.stringify({
			...generatedValues,
			automaticTemplatePublication: { clusterTLS: { deployerPort: false } },
		}),
	);
	decision("enabled");
	const withoutTls = helm(pendingFlags);
	assert.equal(withoutTls.status, 1);
	assert.match(
		withoutTls.stderr,
		/ordinaryProductionReadback requires the production release and publication deployer TLS port/u,
	);

	writeFileSync(
		generated,
		JSON.stringify({
			...generatedValues,
			ordinaryProductionReadback: { directoryTokenSecretName: "" },
		}),
	);
	decision("enabled");
	const withoutIdentity = helm(pendingFlags);
	assert.equal(withoutIdentity.status, 1);
	assert.match(
		withoutIdentity.stderr,
		/ordinaryProductionReadback.directoryTokenSecretName is required/u,
	);
	writeFileSync(generated, JSON.stringify(generatedValues));

	writeFileSync(
		worker,
		JSON.stringify({
			...workerValues,
			ordinaryProductionReadback: { enabled: false },
		}),
	);
	decision("disabled");
	const disabled = helm(productionWorkloadRenderFlags(false));
	assert.equal(disabled.status, 0, disabled.stderr);
	assert.doesNotMatch(
		disabled.stdout,
		/ordinary-readback-installation|ordinary-readback-directory-token|kind: Service\nmetadata:\n {2}name: agent-infra-template-publication/u,
	);
});
