import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse, parseAllDocuments, stringify } from "yaml";
import { packageChart, verifyPackage } from "../deploy/hci/chart-package.mjs";

const namespace = "sh3-static-spaces-prod";
const release = "agents-anywhere-prod";
const fixture = "tests/fixtures/hci-chart";
const chart = "deploy/hci/chart";
const adapterImage =
	"ghcr.io/agoraio-extensions/agent-infra/agents-anywhere-adapter@sha256:c5df85a90ba4e84110e7e444c127126e9807cd30a459ad0cefd2d8091dada6ab";
const routes = [
	"/.well-known/agent-infra-adapter",
	"/v1/resources/query",
	"/v1/executions",
	"/v1/executions/result",
];
const identity = (object) =>
	`${object.apiVersion}/${object.kind}/${object.metadata.namespace ?? namespace}/${object.metadata.name}`;
const baseline = readManifest(
	readFileSync(join(fixture, "native-0.2.5.yaml"), "utf8"),
);

function readManifest(source) {
	const objects = new Map();
	for (const doc of parseAllDocuments(source)) {
		assert.deepEqual(doc.errors, []);
		const object = doc.toJS();
		if (!object) continue;
		const key = identity(object);
		assert(!objects.has(key), key);
		objects.set(key, object);
	}
	return objects;
}

function render(source, ...options) {
	return readManifest(
		execFileSync(
			"helm",
			[
				"template",
				release,
				source,
				"--is-upgrade",
				"--namespace",
				namespace,
				"--kube-version",
				"1.16.14",
				"--api-versions",
				"configuration.konghq.com/v1",
				"-f",
				join(fixture, "native-values.yaml"),
				...options,
			],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		),
	);
}

const adapter = [
	"--set",
	[
		"adapter.enabled=true",
		`adapter.image=${adapterImage}`,
		"adapter.accountsSecret=agents-anywhere-adapter-accounts",
		"adapter.operationClaim=agents-anywhere-adapter-operations",
	].join(","),
];

function assertPreserved(result, enabled) {
	const output = new Map(result);
	if (enabled) {
		const deployment = output.get(
			`apps/v1/Deployment/${namespace}/${release}-adapter`,
		);
		assert.equal(
			deployment.spec.template.spec.containers[0].image,
			adapterImage,
		);
		assert.equal(
			deployment.spec.template.spec.automountServiceAccountToken,
			false,
		);
		const route = output.get(
			`networking.k8s.io/v1beta1/Ingress/${namespace}/${release}-hci-exempt`,
		);
		const oldRoute = baseline.get(identity(route));
		const oldPaths = oldRoute.spec.rules[0].http.paths;
		const newPaths = route.spec.rules[0].http.paths;
		assert.deepEqual(
			newPaths.slice(oldPaths.length).map(({ path, backend }) => {
				assert.equal(backend.serviceName, `${release}-adapter`);
				assert.equal(backend.servicePort, 8080);
				return path;
			}),
			routes,
		);
		const normalizedRoute = structuredClone(route);
		normalizedRoute.spec.rules[0].http.paths = newPaths.slice(
			0,
			oldPaths.length,
		);
		output.set(identity(route), normalizedRoute);
		output.delete(identity(deployment));
		assert(output.delete(`v1/Service/${namespace}/${release}-adapter`));
	}
	assert.deepEqual([...output.keys()].sort(), [...baseline.keys()].sort());
	for (const [key, expected] of baseline)
		assert.deepEqual(output.get(key), expected, key);
}

test("Adapter disabled or enabled preserves all native objects and adds only the approved resources and routes", () => {
	assertPreserved(render(chart), false);
	assertPreserved(render(chart, ...adapter), true);
});

test("Demeter effective Helm metadata can change without changing native objects", (t) => {
	const directory = mkdtempSync(join(tmpdir(), "hci-chart-effective-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	cpSync(chart, directory, { recursive: true });
	const path = join(directory, "Chart.yaml");
	writeFileSync(
		path,
		stringify({
			...parse(readFileSync(path, "utf8")),
			version: "9.8.7",
			appVersion: "synthetic-task-version",
		}),
	);
	assertPreserved(render(directory, ...adapter), true);
});

test("native ConfigMap and Secret changes update their own checksums", () => {
	const annotations = (objects) =>
		objects.get(`apps/v1/Deployment/${namespace}/${release}-api`).spec.template
			.metadata.annotations;
	const original = annotations(render(chart, ...adapter));
	const config = annotations(
		render(chart, ...adapter, "--set", "server.workers=5"),
	);
	const secret = annotations(
		render(
			chart,
			...adapter,
			"--set-string",
			"secrets.serverSecret=synthetic-server-rotated",
		),
	);
	assert.notEqual(config["checksum/config"], original["checksum/config"]);
	assert.equal(config["checksum/secret"], original["checksum/secret"]);
	assert.equal(secret["checksum/config"], original["checksum/config"]);
	assert.notEqual(secret["checksum/secret"], original["checksum/secret"]);
});

test("the packaged Chart renders the same native objects and rejects a mismatched archive", (t) => {
	const directory = mkdtempSync(join(tmpdir(), "hci-chart-package-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const archive = packageChart(chart, directory);
	assertPreserved(render(archive, ...adapter), true);
	const differentChart = join(directory, "different");
	cpSync(chart, differentChart, { recursive: true });
	const values = join(differentChart, "values.yaml");
	writeFileSync(
		values,
		`${readFileSync(values, "utf8")}\n# Different source contents\n`,
	);
	assert.throws(
		() => verifyPackage(differentChart, archive),
		/differs at values.yaml/,
	);
});

test("publication rejects extra Chart files, symlinks and populated secret defaults", (t) => {
	const directory = mkdtempSync(join(tmpdir(), "hci-chart-forbidden-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const source = join(directory, "source");
	const destination = join(directory, "output");
	cpSync(chart, source, { recursive: true });
	const extra = join(source, ".secrets");
	mkdirSync(extra);
	writeFileSync(join(extra, "synthetic.yaml"), "synthetic placeholder\n");
	assert.throws(
		() => packageChart(source, destination),
		/Unexpected Chart source entry/,
	);
	rmSync(extra, { recursive: true });
	const values = join(source, "values.yaml");
	const defaults = parse(readFileSync(values, "utf8"));
	defaults.secrets.serverSecret = "synthetic forbidden default";
	writeFileSync(values, stringify(defaults));
	assert.throws(
		() => packageChart(source, destination),
		/Secret defaults must be empty/,
	);
	rmSync(values);
	symlinkSync(join(process.cwd(), chart, "values.yaml"), values);
	assert.throws(
		() => packageChart(source, destination),
		/Unexpected Chart source entry/,
	);
});

test("the API checksum annotations cannot be overridden", () => {
	for (const key of ["config", "secret"]) {
		assert.throws(
			() =>
				render(
					chart,
					"--set-string",
					`podAnnotations.checksum/${key}=synthetic-override`,
				),
			/podAnnotations must not set checksum/,
		);
	}
});

test("publication cannot run outside the protected main workflow", () => {
	assert.throws(
		() =>
			execFileSync(
				process.execPath,
				["deploy/hci/chart-package.mjs", "unused", "--publish"],
				{
					env: { ...process.env, GITHUB_REF_PROTECTED: "false" },
					stdio: ["ignore", "pipe", "pipe"],
				},
			),
		/Chart release requires the protected main workflow/,
	);
});
