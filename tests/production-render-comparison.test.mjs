import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compareProductionRendering } from "../deploy/ack/production-render-comparison.ts";

const previous = `sha256:${"a".repeat(64)}`;
const target = `sha256:${"b".repeat(64)}`;
const workerDigest = `sha256:${"c".repeat(64)}`;
const image = (digest) => ({ digest });
const adoptedBindings = Buffer.from(
	JSON.stringify({
		digests: {
			CLAUDE: previous,
			CODEX: previous,
			OPENCODE: previous,
			PI: previous,
			RUNTIME_HOST: previous,
			WORKER: previous,
		},
		bindings: {
			api: [{ templateId: "codex", imageDigest: previous }],
			worker: [{ imageDigest: previous, templateId: "codex" }],
		},
	}),
);
const releaseManifests = {
	"templates-amd64": {
		images: {
			claude: image(target),
			codex: image(target),
			opencode: image(target),
			pi: image(target),
		},
	},
	"runtime-host": { images: { runtimeHost: image(target) } },
	"platform-amd64": { images: { platformWorker: image(workerDigest) } },
};
const templates = {
	api: Buffer.from(
		"/* API 配置 */\r\nexport const rows = [/*@@IMAGE_BINDINGS@@*/];\r\n",
	),
	worker: Buffer.from(
		"export const image = '@@IMAGE_WORKER_DIGEST@@';\nexport const rows = [/*@@IMAGE_BINDINGS@@*/];\n",
	),
};

// Fixed hand-written outputs, with the API and Worker keeping their own row layouts.
const historicalModules = {
	api: Buffer.from(
		'/* API 配置 */\r\nexport const rows = [{"templateId":"codex","imageDigest":"' +
			previous +
			'"},{"templateId":"codex","imageDigest":"' +
			target +
			'"},];\r\n',
	),
	worker: Buffer.from(
		`export const image = '${workerDigest}';\nexport const rows = [{"imageDigest":"${previous}","templateId":"codex"},{"imageDigest":"${target}","templateId":"codex"},];\n`,
	),
};
const chart = fileURLToPath(new URL("../deploy/ack/chart", import.meta.url));

function fixture(t) {
	const directory = mkdtempSync(join(tmpdir(), "production-render-test-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const environmentValues = join(directory, "environment.yaml");
	const commonValues = join(directory, "generated-common.yaml");
	writeFileSync(
		environmentValues,
		"ingress:\n  enabled: false\nconfiguration:\n  enabled: false\n",
	);
	writeFileSync(
		commonValues,
		"configuration:\n  enabled: true\n  api:\n    example.txt: c2hhcmVkCg==\n",
	);
	const helm = {
		executable: "helm",
		chart,
		release: "test-render",
		namespace: "test-render",
		kubeVersion: "1.30.0",
		valuesFiles: [environmentValues, commonValues],
	};

	// Independently assemble the hand-written values layer and capture raw Helm stdout.
	function captureHistorical(modules = historicalModules) {
		const historicalValues = join(directory, "generated-historical.yaml");
		writeFileSync(
			historicalValues,
			"configuration:\n" +
				"  api:\n    configuration.mjs: " +
				modules.api.toString("base64") +
				"\n" +
				"  worker:\n    configuration.mjs: " +
				modules.worker.toString("base64") +
				"\n",
		);
		const manifest = execFileSync("helm", [
			"template",
			"test-render",
			chart,
			"--namespace",
			"test-render",
			"--kube-version",
			"1.30.0",
			"-f",
			environmentValues,
			"-f",
			commonValues,
			"-f",
			historicalValues,
		]);
		return { ...modules, manifest };
	}

	return { helm, captureHistorical };
}

test("independently derived production modules and full Helm stdout match the hand-written bytes", (t) => {
	const { helm, captureHistorical } = fixture(t);
	const historical = captureHistorical();
	assert.match(historical.manifest.toString(), /kind: Deployment/u);
	assert.match(historical.manifest.toString(), /example\.txt/u);
	assert.ok(historical.manifest.includes(historical.api.toString("base64")));
	assert.ok(historical.manifest.includes(historical.worker.toString("base64")));
	assert.deepEqual(
		compareProductionRendering({
			historical,
			adoptedBindings,
			releaseManifests,
			templates,
			helm,
		}),
		{ api: "same", worker: "same", manifest: "same" },
	);
});

test("changing only API line endings changes API and Helm bytes", (t) => {
	const { helm, captureHistorical } = fixture(t);
	const historical = captureHistorical();
	assert.deepEqual(
		compareProductionRendering({
			historical,
			adoptedBindings,
			releaseManifests,
			templates: {
				...templates,
				api: Buffer.from(templates.api.toString().replaceAll("\r\n", "\n")),
			},
			helm,
		}),
		{ api: "different", worker: "same", manifest: "different" },
	);
});

test("reversing only the hand-written Worker binding rows changes Worker and Helm bytes", (t) => {
	const { helm, captureHistorical } = fixture(t);
	const historical = captureHistorical({
		...historicalModules,
		worker: Buffer.from(
			`export const image = '${workerDigest}';\nexport const rows = [{"imageDigest":"${target}","templateId":"codex"},{"imageDigest":"${previous}","templateId":"codex"},];\n`,
		),
	});
	assert.deepEqual(
		compareProductionRendering({
			historical,
			adoptedBindings,
			releaseManifests,
			templates,
			helm,
		}),
		{ api: "same", worker: "different", manifest: "different" },
	);
});

test("changing only the Worker digest in the target receipt changes Worker and Helm bytes", (t) => {
	const { helm, captureHistorical } = fixture(t);
	const historical = captureHistorical();
	assert.deepEqual(
		compareProductionRendering({
			historical,
			adoptedBindings,
			releaseManifests: {
				...releaseManifests,
				"platform-amd64": { images: { platformWorker: image(previous) } },
			},
			templates,
			helm,
		}),
		{ api: "same", worker: "different", manifest: "different" },
	);
});

test("appending only a manifest newline changes the manifest result", (t) => {
	const { helm, captureHistorical } = fixture(t);
	const historical = captureHistorical();
	historical.manifest = Buffer.concat([historical.manifest, Buffer.from("\n")]);
	assert.deepEqual(
		compareProductionRendering({
			historical,
			adoptedBindings,
			releaseManifests,
			templates,
			helm,
		}),
		{ api: "same", worker: "same", manifest: "different" },
	);
});

test("a hand-written module cannot substitute for the derived template", (t) => {
	const { helm, captureHistorical } = fixture(t);
	const historical = captureHistorical();
	assert.throws(
		() =>
			compareProductionRendering({
				historical,
				adoptedBindings,
				releaseManifests,
				templates: { ...templates, worker: historical.worker },
				helm,
			}),
		{ message: "PRODUCTION_RENDER_TEMPLATE_INVALID" },
	);
});
