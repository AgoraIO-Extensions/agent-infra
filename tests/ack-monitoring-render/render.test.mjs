import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const releaseNamespace = "render-fixture";
const registry = "registry.example.test";
const digest = (text) => `sha256:${text.repeat(64)}`;
const image = (name, hex) => `${registry}/test/${name}@${digest(hex)}`;
const publicTestRepo = "https://github.com/render-fixture/repository";
// These inputs belong to a standalone Node test outside Turborepo.
const { ARC_SCALE_SET_CHART: arcArchive, LEGACY_MONITORING_CHARTS: legacy } =
	process.env;
const candidates = fileURLToPath(
	new URL("../../deploy/ack/observability/", import.meta.url),
);
const runner = fileURLToPath(
	new URL("../../deploy/ack/runners/render-scale-set.ts", import.meta.url),
);

const exporterArchives = {
	"kube-state-metrics-9.1.0.tgz":
		"eaf73a801025efba856a6d1567c64888a19300ad642908e5890c3c556cb60b20",
	"prometheus-node-exporter-6.0.0.tgz":
		"9e5f54b9e5cd8ff8938a3b46fb10f972f6e384aaf83668d4970bf3ee3d025e87",
};
const arcArchiveHash =
	"233b3c53a7c5ebe91f24ca87736f4b76caf1ae2079482a1d036da828cbe247b1";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "monitoring-chart-render-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const env = {
		PATH: process.env.PATH,
		HOME: dir,
		HELM_CONFIG_HOME: join(dir, "config"),
		HELM_CACHE_HOME: join(dir, "cache"),
		HELM_DATA_HOME: join(dir, "data"),
		KUBECONFIG: join(dir, "no-cluster"),
	};
	const helm = (args) => execFileSync("helm", args, { env, timeout: 15_000 });
	assert.match(
		helm(["version", "--short"]).toString(),
		/^v3\.18\.5(?:\+|\s|$)/u,
	);
	return {
		dir,
		env,
		helm,
		valuesFile(values) {
			const file = join(dir, "values.json");
			writeFileSync(file, JSON.stringify(values));
			return file;
		},
	};
}

function assertParity(name, before, after) {
	const hash = sha256(before);
	assert.ok(before.length > 0, `${name} must produce a manifest`);
	assert.ok(
		before.equals(after),
		`${name} byte mismatch: legacy ${hash}, migrated ${sha256(after)}`,
	);
	return hash;
}

const metrics = {
	cluster: "fixture",
	targetNamespace: "fixture-workloads",
	nodes: [
		{
			name: "fixture-node",
			address: "192.0.2.41",
			exporterServerName: "node.example.test",
			exporterTrust:
				"-----BEGIN CERTIFICATE-----\nRklYVFVSRQ==\n-----END CERTIFICATE-----\n",
		},
	],
	image: image("metrics", "1"),
	servingSecret: "fixture-metrics-tls",
	historyClaim: "fixture-history",
	historyRetentionHours: 3,
	historyRetentionSizeGB: 2,
	grafanaRelease: "fixture-grafana",
	platformClientIssuer: "fixture-issuer",
	includeAcceptanceFixture: true,
};
const grafana = {
	host: "grafana.example.test",
	ingressClassName: "fixture-ingress",
	tlsSecret: "fixture-grafana-tls",
	databaseSecret: "fixture-db",
	armsCredentialsSecret: "fixture-collector-auth",
	metricsClientTLSSecret: "fixture-metrics-tls",
	databaseCA: "fixture-db-ca",
	grafanaImage: image("grafana", "2"),
	gatewayImage: image("gateway", "3"),
	dashboardJson: '{"title":"Fixture dashboard"}',
	datasourceYaml: "apiVersion: 1\ndatasources: []\n",
	providerYaml: "apiVersion: 1\nproviders: []\n",
	imagePullSecrets: [{ name: "fixture-image-pull" }],
	queryObserver: {
		configJson: "{}",
		image: image("query-observer", "4"),
		databaseSecret: "fixture-observer-db",
	},
};
const exporters = {
	collector: { name: "fixture-collector", namespace: "fixture-metrics" },
	inventory: {
		namespaces: ["fixture-workloads"],
		image: { registry, sha: digest("5") },
	},
	nodes: {
		image: { registry, digest: digest("6") },
		kubeRBACProxy: { image: { registry, sha: digest("7") } },
	},
};

const chartCases = [
	["ack-resource-metrics", "managed", metrics],
	[
		"ack-resource-metrics",
		"self-hosted",
		{
			...metrics,
			selfHostedExportersNamespace: "fixture-exporters",
		},
	],
	["grafana", "with query observer", grafana],
	[
		"grafana",
		"without query observer",
		{ ...grafana, queryObserver: undefined },
	],
	["resource-exporters", "scoped exporters", exporters],
];

test("monitoring charts render byte-for-byte from the fixed old templates and the migrated templates", async (t) => {
	assert.ok(
		legacy && isAbsolute(legacy),
		"set LEGACY_MONITORING_CHARTS to the absolute path of the synthetic legacy charts",
	);
	for (const [name, mode, values] of chartCases) {
		await t.test(`${name} ${mode}`, (subtest) => {
			const h = fixture(subtest);
			const before = join(legacy, name);
			const valuesForMode = { ...values };
			if (name === "ack-resource-metrics") {
				const policy = readFileSync(
					join(before, "templates", "networkpolicy.yaml"),
					"utf8",
				);
				const legacyNamespaces = [
					...policy.matchAll(
						/namespaceSelector: \{matchLabels: \{kubernetes\.io\/metadata\.name: ([a-z0-9-]+)\}\}/gu,
					),
				];
				assert.equal(legacyNamespaces.length, 2);
				valuesForMode.dnsNamespace = legacyNamespaces[1][1];
				if (mode === "managed") {
					const template = readFileSync(
						join(before, "templates", "config.yaml"),
						"utf8",
					);
					const target = /\{\{ else \}\}([a-z0-9.-]+:8080)\{\{ end \}\}/u.exec(
						template,
					);
					assert.ok(target, "original managed inventory target");
					valuesForMode.managedInventoryTarget = target[1];
					valuesForMode.managedExportersNamespace = legacyNamespaces[0][1];
				}
			}
			const args = ["-n", releaseNamespace, "-f", h.valuesFile(valuesForMode)];
			const release = `fixture-${name}`;
			const after = join(h.dir, name);
			cpSync(join(candidates, name), after, { recursive: true });
			if (name === "resource-exporters") {
				mkdirSync(join(after, "charts"), { recursive: true });
				for (const [archive, hash] of Object.entries(exporterArchives)) {
					const bytes = readFileSync(join(before, "charts", archive));
					assert.equal(sha256(bytes), hash, archive);
					writeFileSync(join(after, "charts", archive), bytes);
				}
			}
			const hash = assertParity(
				mode,
				h.helm(["template", release, before, ...args]),
				h.helm(["template", release, after, ...args]),
			);
			subtest.diagnostic(`sha256 ${hash}`);
		});
	}
});

const runnerValues = {
	githubConfigUrl: publicTestRepo,
	githubConfigSecret: "fixture-github-app",
	controllerServiceAccount: {
		namespace: "fixture-controller",
		name: "fixture-controller",
	},
	minRunners: 0,
	maxRunners: 2,
	template: {
		spec: {
			containers: [
				{
					name: "runner",
					image: image("base-runner", "8"),
					command: ["/home/runner/run.sh"],
				},
			],
		},
	},
};
const runnerCases = [
	[
		"deploy",
		runnerValues,
		[
			"--set",
			"runnerScaleSetName=fixture-deploy",
			"--set-string",
			`template.spec.containers[0].image=${image("deployment-runner", "9")}`,
		],
		["--runner-image", image("deployment-runner", "9")],
	],
	["mirror", runnerValues, ["--set", "runnerScaleSetName=fixture-mirror"], []],
	["ci", { ...runnerValues, maxRunners: 4 }, [], []],
	[
		"ci",
		{ ...runnerValues, maxRunners: 4 },
		["--show-only", "templates/autoscalingrunnerset.yaml"],
		["--ci-preflight"],
	],
];

test("deploy, mirror and CI render with the fixed upstream chart and legacy arguments", async (t) => {
	for (const [role, values, legacyArgs, cliArgs] of runnerCases) {
		await t.test(
			`${role}${cliArgs.includes("--ci-preflight") ? " preflight" : ""}`,
			(subtest) => {
				const h = fixture(subtest);
				assert.ok(
					arcArchive && isAbsolute(arcArchive),
					"set ARC_SCALE_SET_CHART to the absolute path of the pinned archive",
				);
				assert.equal(
					sha256(readFileSync(arcArchive)),
					arcArchiveHash,
					"ARC archive bytes",
				);
				const release = `fixture-${role}`;
				const valuesFile = h.valuesFile(values);
				const before = h.helm([
					"template",
					release,
					arcArchive,
					"-n",
					releaseNamespace,
					"-f",
					valuesFile,
					...legacyArgs,
				]);
				const after = execFileSync(
					process.execPath,
					[
						runner,
						"--role",
						role,
						"--release",
						release,
						"--namespace",
						releaseNamespace,
						"--chart",
						arcArchive,
						"--values",
						valuesFile,
						...cliArgs,
					],
					{
						env: h.env,
						timeout: 15_000,
					},
				);
				const hash = assertParity(role, before, after);
				subtest.diagnostic(`sha256 ${hash}`);
			},
		);
	}
});

test("managed monitoring takes the inventory endpoint and both egress namespaces from values", (t) => {
	const h = fixture(t);
	const values = {
		...metrics,
		managedInventoryTarget: "inventory.example.test:8080",
		managedExportersNamespace: "fixture-managed-exporters",
		dnsNamespace: "fixture-dns",
	};
	const chart = join(candidates, "ack-resource-metrics");
	const args = [
		"template",
		"fixture-metrics",
		chart,
		"-n",
		releaseNamespace,
		"-f",
	];
	const manifests = h.helm([...args, h.valuesFile(values)]).toString("utf8");
	assert.match(manifests, /targets: \[inventory\.example\.test:8080\]/u);
	assert.match(
		manifests,
		/kubernetes\.io\/metadata\.name: fixture-managed-exporters/u,
	);
	assert.match(manifests, /kubernetes\.io\/metadata\.name: fixture-dns/u);
});

test("scale set renderer rejects a substituted chart archive before invoking Helm", (t) => {
	const h = fixture(t);
	const chart = join(h.dir, "unverified.tgz");
	writeFileSync(chart, "synthetic archive substitution");
	assert.throws(
		() =>
			execFileSync(
				process.execPath,
				[
					runner,
					"--role",
					"ci",
					"--release",
					"fixture-ci",
					"--namespace",
					releaseNamespace,
					"--chart",
					chart,
					"--values",
					h.valuesFile(runnerValues),
				],
				{ env: { ...h.env, PATH: "" }, stdio: "pipe", timeout: 15_000 },
			),
		(error) =>
			error.status === 1 &&
			error.stderr.toString().trim() === "ARC chart archive checksum mismatch",
	);
});
