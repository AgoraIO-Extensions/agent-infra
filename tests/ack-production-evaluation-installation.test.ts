import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseAllDocuments } from "yaml";
import * as installation from "../deploy/ack/production-evaluation-input.ts";
import { productionChartValues } from "./fixtures/ack-chart-values.ts";
import { renderAckChart } from "./support/ack-chart.ts";

const modulePath = new URL(
	"../deploy/ack/production-evaluation-input.ts",
	import.meta.url,
);
const namespace = "agent-infra";
const runtimeSecretName = "agent-infra-evaluation-storage";
const bindingId = "83cc63cf-9876-4413-82d1-e35dc40c5236";
const raw = Buffer.from(
	`${JSON.stringify(
		{
			schemaVersion: 1,
			namespace,
			bindingId,
			accessKeyId: `eval-${"1".repeat(32)}`,
			secretAccessKey: Buffer.alloc(32, 23).toString("base64url"),
		},
		null,
		2,
	)}\n`,
);
const encoded = raw.toString("base64");
const reference = {
	namespace,
	runtimeSecretName,
	bindingId,
	enabled: false,
	sha256: createHash("sha256").update(raw).digest("hex"),
};
const chartFixture = productionChartValues();
const image = `fixture.invalid/scanner@sha256:${"1".repeat(64)}`;
const baseline = {
	...chartFixture,
	agentVersion: "1.0.0",
	images: { api: image },
	configuration: {
		...chartFixture.configuration,
		operations: { "configuration.json": "e30=" },
	},
	workloadNamespace: namespace,
	chartSecrets: { enabled: true, items: {} },
	skillHub: {
		enabled: true,
		scannerImage: image,
		objectStorage: { enabled: true },
	},
	operations: { enabled: true, configurationSecret: "fixture-operations" },
};

test("the installer renderer uses the pinned tool checkout independently of the frozen App", async (t) => {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "eval-install-source-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const tools = join(root, "tools");
	const app = join(root, "app");
	const chart = join(tools, "deploy/ack/chart");
	const renderer = join(chart, "..", "production-evaluation-input.ts");
	mkdirSync(join(chart, "templates"), { recursive: true });
	writeFileSync(join(tools, ".gitignore"), "node_modules/\nlocal-chart.yaml\n");
	mkdirSync(join(app, "scripts"), { recursive: true });
	mkdirSync(join(app, ".secrets/prod"), { recursive: true });
	const shell = join(root, "bin");
	mkdirSync(shell);
	const declaration = join(app, ".secrets/prod/secrets.json");
	const queryLog = join(root, "reads");
	const rendererLog = join(root, "renderer-path");
	const fixture = join(root, "fixture");
	writeFileSync(queryLog, "");
	writeFileSync(fixture, `6a6651b9-2bd9-4324-8138-3ce4ee9a5236\n${encoded}`);
	writeFileSync(
		join(shell, "kubectl"),
		`#!/bin/sh
set -eu
[ "$#" = 10 ] && [ "$1" = --kubeconfig ] && [ "$2" = fixture-kubeconfig ] &&
[ "$4" = -n ] && [ "$5" = agent-infra-deployer ] &&
[ "$6" = get ] && [ "$7" = secret ] && [ "$8" = production-deployer ] &&
[ "$9" = -o ]
case "\${10}" in *evaluation-storage-runtime-v1*) ;; *) exit 1 ;; esac
printf 'read\n' >> "$EVAL_TEST_QUERY_LOG"
if [ -f "$EVAL_TEST_DRIFT_TRIGGER" ]; then
  printf '\n// local edit during source read\n' >> "$EVAL_TEST_ORIGINAL_RENDERER"
  printf 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: local-chart-edit-during-source-read\n' > "$EVAL_TEST_ORIGINAL_CHART/templates/local-chart.yaml"
fi
if [ -f "$EVAL_TEST_YAML_TRIGGER" ]; then
  mv "$EVAL_TEST_ORIGINAL_YAML" "$EVAL_TEST_ORIGINAL_YAML-away"
fi
cat "$EVAL_TEST_FIXTURE"
`,
		{ mode: 0o700 },
	);
	writeFileSync(join(app, "values-prod.yaml"), "{}\n");
	writeFileSync(
		join(app, "values-generic-chart-prod.yaml"),
		"evaluationStorage: { enabled: false }\n",
	);
	writeFileSync(
		join(app, "scripts/render-values.mjs"),
		`
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
const { values: flags } = parseArgs({ options: { env: {type:"string"}, "preflight-pending": {type:"boolean"} } });
if (flags.env !== "prod") throw Error();
writeFileSync(process.env.EVAL_TEST_RENDERER_LOG, process.env.AGENT_INFRA_EVALUATION_RENDERER_MODULE);
const { requireProductionEvaluationEnvironmentValues, renderProductionEvaluationStorage } = await import(pathToFileURL(process.env.AGENT_INFRA_EVALUATION_RENDERER_MODULE));
requireProductionEvaluationEnvironmentValues(fileURLToPath(new URL("..", import.meta.url)));
const values = ${JSON.stringify(baseline)};
const input = JSON.parse(readFileSync(new URL("../.secrets/prod/secrets.json", import.meta.url)));
renderProductionEvaluationStorage(values, input, "agent-infra", { executorStdin: true });
if (process.env.EVAL_TEST_TOOL_DRIFT) appendFileSync(process.env.EVAL_TEST_ORIGINAL_RENDERER, "\\n// changed");
if (process.env.EVAL_TEST_FAIL_RENDERER) { console.error(values); process.exit(3); }
process.stdout.write(JSON.stringify(values));
`,
	);
	cpSync(modulePath, renderer);
	for (const file of [
		"production-configuration.ts",
		"production-image-markers.ts",
		"production-render-values.ts",
	]) {
		cpSync(
			new URL(`../deploy/ack/${file}`, import.meta.url),
			join(dirname(renderer), file),
		);
	}
	writeFileSync(
		join(chart, "Chart.yaml"),
		"apiVersion: v2\nname: fixture\nversion: 0.1.0\n",
	);
	const git = (dir: string, ...args: string[]) =>
		execFileSync("git", ["-C", dir, ...args], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	for (const dir of [app, tools]) {
		git(dir, "init");
		git(dir, "add", ".");
		git(
			dir,
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.invalid",
			"commit",
			"--allow-empty",
			"-m",
			"fixture",
		);
	}
	const sha = git(tools, "rev-parse", "HEAD");
	git(tools, "update-ref", "refs/remotes/origin/main", sha);
	const { requireProductionEvaluationInstallerSource } = installation;
	const env = {
		AGENT_INFRA_CHART_DIR: chart,
		AGENT_INFRA_PRODUCTION_EXECUTOR_SHA: sha,
		AGENT_INFRA_EVALUATION_RENDERER_MODULE: renderer,
		AGENT_INFRA_SOURCE_WORKTREE: app,
		AGENT_INFRA_KUBECONFIG: "fixture-kubeconfig",
		EVAL_TEST_QUERY_LOG: queryLog,
		EVAL_TEST_FIXTURE: fixture,
		EVAL_TEST_RENDERER_LOG: rendererLog,
		EVAL_TEST_DRIFT_TRIGGER: join(root, "drift-trigger"),
		EVAL_TEST_ORIGINAL_RENDERER: renderer,
		EVAL_TEST_ORIGINAL_CHART: chart,
		EVAL_TEST_ORIGINAL_YAML: join(tools, "node_modules/yaml"),
		EVAL_TEST_YAML_TRIGGER: join(root, "yaml-trigger"),
		PATH: `${shell}:${process.env.PATH}`,
	};
	assert.equal(
		requireProductionEvaluationInstallerSource(env).renderer,
		renderer,
	);
	for (const wrong of [
		{ AGENT_INFRA_CHART_DIR: undefined },
		{ AGENT_INFRA_PRODUCTION_EXECUTOR_SHA: git(app, "rev-parse", "HEAD") },
		{ AGENT_INFRA_EVALUATION_RENDERER_MODULE: modulePath.pathname },
	])
		assert.throws(
			() => requireProductionEvaluationInstallerSource({ ...env, ...wrong }),
			/^Error: DEPLOY_EVALUATION_INSTALLER_SOURCE_INVALID$/u,
		);
	const extra = join(chart, "templates/local-chart.yaml");
	writeFileSync(
		extra,
		"apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: extra-local-chart-input\n",
	);
	assert.equal(
		git(tools, "status", "--porcelain", "--untracked-files=all"),
		"",
	);
	assert.match(
		execFileSync("helm", ["template", "fixture", chart], { encoding: "utf8" }),
		/name: extra-local-chart-input/u,
	);
	assert.throws(
		() => requireProductionEvaluationInstallerSource(env),
		/^Error: DEPLOY_EVALUATION_INSTALLER_SOURCE_INVALID$/u,
	);
	rmSync(extra);
	const chartYaml = join(chart, "Chart.yaml");
	const chartContents = readFileSync(chartYaml, "utf8");
	git(
		tools,
		"update-index",
		"--assume-unchanged",
		"deploy/ack/chart/Chart.yaml",
	);
	writeFileSync(chartYaml, chartContents.replace("0.1.0", "0.2.0"));
	assert.equal(
		git(tools, "status", "--porcelain", "--untracked-files=all"),
		"",
	);
	assert.throws(
		() => requireProductionEvaluationInstallerSource(env),
		/^Error: DEPLOY_EVALUATION_INSTALLER_SOURCE_INVALID$/u,
	);
	writeFileSync(chartYaml, chartContents);
	git(
		tools,
		"update-index",
		"--no-assume-unchanged",
		"deploy/ack/chart/Chart.yaml",
	);
	mkdirSync(join(tools, "node_modules"));
	writeFileSync(join(tools, "node_modules/fixture-dependency"), "");
	symlinkSync(
		fileURLToPath(new URL("../node_modules/yaml", import.meta.url)),
		join(tools, "node_modules/yaml"),
	);
	const prepare = async (extraEnv = {}) => {
		const directory = mkdtempSync(join(root, "pinned-"));
		const pinnedRenderer = join(directory, "production-evaluation-input.ts");
		const bytes = execFileSync("git", [
			"-C",
			tools,
			"show",
			`${sha}:deploy/ack/production-evaluation-input.ts`,
		]);
		writeFileSync(pinnedRenderer, bytes, { mode: 0o400, flag: "wx" });
		const pinned = await import(pathToFileURL(pinnedRenderer).href);
		return pinned.prepareProductionEvaluationInstallation(directory, {
			...env,
			...extraEnv,
		});
	};
	const prepared = await prepare();
	const { renderValues } = prepared;
	await t.test(
		"installer rejects changes to an approved configuration dependency",
		async () => {
			const other = await prepare();
			const staged = join(other.chart, "..", "production-image-markers.ts");
			rmSync(staged);
			writeFileSync(staged, "export {};\n", { mode: 0o400 });
			assert.throws(
				other.requireUnchanged,
				/^Error: DEPLOY_EVALUATION_INSTALLER_SOURCE_INVALID$/u,
			);
		},
	);
	assert.equal(
		requireProductionEvaluationInstallerSource(env).renderer,
		renderer,
	);
	writeFileSync(declaration, JSON.stringify({ items: {} }));
	assert.deepEqual(JSON.parse(renderValues(app, [])), baseline);
	assert.equal(
		readFileSync(queryLog, "utf8"),
		"",
		"an ordinary installer must not read the protected source",
	);
	for (const layer of ["values-prod.yaml", "values-generic-chart-prod.yaml"]) {
		const path = join(app, layer);
		writeFileSync(path, "evaluationStorage: { enabled: true }\n");
		assert.throws(
			() => renderValues(app, []),
			/DEPLOY_EVALUATION_ENVIRONMENT_INVALID/u,
		);
		writeFileSync(path, "{}\n");
	}

	for (const [enabled, args] of [
		[false, []],
		[true, ["--preflight-pending"]],
		[true, []],
	] as const) {
		writeFileSync(
			declaration,
			JSON.stringify({
				items: {},
				evaluationStorageInput: { ...reference, enabled },
			}),
		);
		const rendered = JSON.parse(renderValues(app, args));
		assert.ok(
			rendered.chartSecrets.items[runtimeSecretName].data["runtime.json"] ===
				encoded,
		);
		for (const role of ["api", "worker"]) {
			assert.equal(
				Object.hasOwn(
					rendered.configuration[role],
					"evaluation-storage-runtime.json",
				),
				enabled,
			);
			if (enabled)
				assert.ok(
					rendered.configuration[role]["evaluation-storage-runtime.json"] ===
						encoded,
				);
		}
		const chartResult = renderAckChart(rendered, "agent-infra-helm-history");
		assert.equal(chartResult.status, 0, chartResult.stderr);
		assert.equal(
			chartResult.stdout.includes("kind: Job") &&
				chartResult.stdout.includes("EVALUATION_STORAGE"),
			enabled,
		);
	}
	assert.equal(readFileSync(queryLog, "utf8"), "read\n".repeat(3));
	const failingRenderer = await prepare({ EVAL_TEST_FAIL_RENDERER: "1" });
	assert.throws(
		() => failingRenderer.renderValues(app, []),
		/^Error: DEPLOY_EVALUATION_INSTALLER_RENDER_FAILED$/u,
	);
	for (const [bad, code] of [
		[{ ...reference, sha256: "0".repeat(64) }, "INPUT_INVALID"],
		[
			{ ...reference, bindingId: "96b2042a-c578-4349-b443-cbac87cb5236" },
			"INPUT_INVALID",
		],
		[{ ...reference, namespace: "other" }, "REFERENCE_INVALID"],
		[{ ...reference, runtimeSecretName: "unapproved" }, "REFERENCE_INVALID"],
	] as const) {
		writeFileSync(
			declaration,
			JSON.stringify({ items: {}, evaluationStorageInput: bad }),
		);
		assert.throws(
			() => renderValues(app, []),
			new RegExp(`^Error: DEPLOY_EVALUATION_${code}$`, "u"),
		);
	}
	writeFileSync(fixture, "6a6651b9-2bd9-4324-8138-3ce4ee9a5236\n");
	writeFileSync(
		declaration,
		JSON.stringify({ items: {}, evaluationStorageInput: reference }),
	);
	assert.throws(
		() => renderValues(app, []),
		/^Error: DEPLOY_EVALUATION_INPUT_MISSING$/u,
	);
	writeFileSync(fixture, `6a6651b9-2bd9-4324-8138-3ce4ee9a5236\n${encoded}`);
	mkdirSync(join(root, "node_modules"));
	symlinkSync(
		fileURLToPath(new URL("../node_modules/yaml", import.meta.url)),
		join(root, "node_modules/yaml"),
	);
	rmSync(rendererLog);
	writeFileSync(env.EVAL_TEST_YAML_TRIGGER, "");
	assert.throws(
		() => renderValues(app, []),
		/^Error: DEPLOY_EVALUATION_INSTALLER_YAML_UNAVAILABLE$/u,
	);
	assert.equal(existsSync(rendererLog), false);
	const rendererWithoutYaml = spawnSync(
		process.execPath,
		[join(app, "scripts/render-values.mjs"), "--env", "prod"],
		{
			env: {
				...env,
				AGENT_INFRA_CHART_DIR: prepared.chart,
				AGENT_INFRA_EVALUATION_RENDERER_MODULE: join(
					prepared.chart,
					"..",
					"production-evaluation-input.ts",
				),
			},
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	assert.equal(rendererWithoutYaml.status, 1);
	assert.match(
		rendererWithoutYaml.stderr,
		/DEPLOY_EVALUATION_INSTALLER_YAML_UNAVAILABLE/u,
	);
	assert.equal(rendererWithoutYaml.stdout, "");
	rmSync(env.EVAL_TEST_YAML_TRIGGER);
	renameSync(
		`${env.EVAL_TEST_ORIGINAL_YAML}-away`,
		env.EVAL_TEST_ORIGINAL_YAML,
	);
	const afterLoadDrift = await prepare({ EVAL_TEST_TOOL_DRIFT: "1" });
	assert.throws(
		() => afterLoadDrift.renderValues(app, []),
		/DEPLOY_EVALUATION_INSTALLER_SOURCE_INVALID/u,
	);
	git(tools, "restore", "deploy/ack/production-evaluation-input.ts");
	writeFileSync(env.EVAL_TEST_DRIFT_TRIGGER, "");
	assert.throws(
		() => renderValues(app, []),
		/^Error: DEPLOY_EVALUATION_INSTALLER_SOURCE_INVALID$/u,
	);
	const pinnedRenderer = join(
		prepared.chart,
		"..",
		"production-evaluation-input.ts",
	);
	assert.equal(readFileSync(rendererLog, "utf8"), pinnedRenderer);
	assert.notDeepEqual(readFileSync(renderer), readFileSync(pinnedRenderer));
	assert.match(
		execFileSync("helm", ["template", "fixture", chart], { encoding: "utf8" }),
		/name: local-chart-edit-during-source-read/u,
	);
	assert.doesNotMatch(
		execFileSync("helm", ["template", "fixture", prepared.chart], {
			encoding: "utf8",
		}),
		/name: local-chart-edit-during-source-read/u,
	);
	assert.throws(
		prepared.requireUnchanged,
		/^Error: DEPLOY_EVALUATION_INSTALLER_SOURCE_INVALID$/u,
	);
	rmSync(env.EVAL_TEST_DRIFT_TRIGGER);
	rmSync(extra);
	writeFileSync(renderer, "dirty");
	assert.throws(
		() => requireProductionEvaluationInstallerSource(env),
		/DEPLOY_EVALUATION_INSTALLER_SOURCE_INVALID/u,
	);
	git(tools, "restore", "deploy/ack/production-evaluation-input.ts");
	const dependency = join(tools, "node_modules/fixture-dependency");
	writeFileSync(
		dependency,
		"apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: linked-local-chart-input\n",
	);
	symlinkSync(dependency, join(chart, "templates/link.yaml"));
	git(tools, "add", ".");
	git(
		tools,
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@example.invalid",
		"commit",
		"-m",
		"linked input",
	);
	const linkedSha = git(tools, "rev-parse", "HEAD");
	git(tools, "update-ref", "refs/remotes/origin/main", linkedSha);
	assert.match(
		execFileSync("helm", ["template", "fixture", chart], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}),
		/name: linked-local-chart-input/u,
	);
	assert.throws(
		() =>
			requireProductionEvaluationInstallerSource({
				...env,
				AGENT_INFRA_PRODUCTION_EXECUTOR_SHA: linkedSha,
			}),
		/^Error: DEPLOY_EVALUATION_INSTALLER_SOURCE_INVALID$/u,
	);
});

test("rendered target and retained Helm values establish the same named Secret contract", () => {
	const {
		requireProductionEvaluationSecret,
		requireProductionEvaluationLiveSecret,
	} = installation;
	const rendered = JSON.parse(
		execFileSync(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				`
import { renderProductionEvaluationStorage } from ${JSON.stringify(modulePath.href)};
const [values, approval] = process.argv.slice(1).map(JSON.parse);
renderProductionEvaluationStorage(values, approval, "agent-infra", { executorStdin: true });
process.stdout.write(JSON.stringify(values));
`,
				JSON.stringify(baseline),
				JSON.stringify({ items: {}, evaluationStorageInput: reference }),
			],
			{ input: encoded, encoding: "utf8" },
		),
	);
	const chart = renderAckChart(rendered, "agent-infra-helm-history");
	assert.equal(chart.status, 0, chart.stderr);
	const documents = parseAllDocuments(chart.stdout)
		.map((doc) => doc.toJS())
		.filter(Boolean);
	const contract = {
		key: runtimeSecretName,
		type: "Opaque",
		immutable: false,
		keep: true,
		sha256: reference.sha256,
	};
	assert.deepEqual(
		requireProductionEvaluationSecret(documents, {
			approvedManifest: { items: {}, evaluationStorageInput: reference },
		}),
		contract,
	);
	assert.deepEqual(
		requireProductionEvaluationSecret(documents, { retainedValues: rendered }),
		contract,
	);
	const secret = documents.find(
		(document) => document.metadata?.name === runtimeSecretName,
	);
	const unrelated = documents.filter((document) => document !== secret);
	assert.equal(
		requireProductionEvaluationSecret(unrelated, {
			approvedManifest: { items: {} },
		}),
		undefined,
	);
	assert.equal(
		requireProductionEvaluationSecret(unrelated, { retainedValues: null }),
		undefined,
	);
	assert.throws(
		() => requireProductionEvaluationSecret(documents, { retainedValues: {} }),
		/DEPLOY_EVALUATION_SECRET_CONTRACT_INVALID/u,
	);
	assert.throws(
		() =>
			requireProductionEvaluationSecret(unrelated, {
				retainedValues: rendered,
			}),
		/DEPLOY_EVALUATION_SECRET_CONTRACT_INVALID/u,
	);
	assert.throws(
		() =>
			requireProductionEvaluationSecret([...documents, secret], {
				retainedValues: rendered,
			}),
		/DEPLOY_EVALUATION_SECRET_CONTRACT_INVALID/u,
	);
	for (const update of [
		(resource: typeof secret) => {
			resource.metadata.namespace = "foreign";
		},
		(resource: typeof secret) => {
			resource.type = "kubernetes.io/tls";
		},
		(resource: typeof secret) => {
			delete resource.metadata.annotations["helm.sh/resource-policy"];
		},
		(resource: typeof secret) => {
			resource.metadata.labels["app.kubernetes.io/managed-by"] = "foreign";
		},
		(resource: typeof secret) => {
			resource.metadata.name += "-fake";
		},
		(resource: typeof secret) => {
			resource.immutable = true;
		},
		(resource: typeof secret) => {
			resource.data["runtime.json"] = Buffer.concat([
				raw,
				Buffer.from(" "),
			]).toString("base64");
		},
	]) {
		const changed = structuredClone(secret);
		update(changed);
		assert.throws(
			() =>
				requireProductionEvaluationSecret([...unrelated, changed], {
					retainedValues: rendered,
				}),
			/^Error: DEPLOY_EVALUATION_SECRET_CONTRACT_INVALID$/u,
		);
	}
	const live = structuredClone(secret);
	live.metadata.annotations["meta.helm.sh/release-name"] = namespace;
	live.metadata.annotations["meta.helm.sh/release-namespace"] =
		"agent-infra-helm-history";
	requireProductionEvaluationLiveSecret(undefined, [contract]);
	requireProductionEvaluationLiveSecret(live, [contract]);
	live.data["runtime.json"] = Buffer.concat([raw, Buffer.from(" ")]).toString(
		"base64",
	);
	assert.throws(
		() => requireProductionEvaluationLiveSecret(live, [contract]),
		/^Error: DEPLOY_EVALUATION_SECRET_MOVED$/u,
	);
});
