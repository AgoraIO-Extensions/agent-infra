import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { preflightManifest } from "../deploy/ack/production-deploy.ts";
import { renderSelectedProductionValues } from "../deploy/ack/production-render-values.ts";
import { productionChartValues } from "./fixtures/ack-chart-values.ts";

const sha = "a".repeat(40);
const namespace = "agent-infra";
const publishedPrefix = "published.fixture.invalid/platform";
const pullPrefix = "pull.fixture.invalid/platform";
const digest = (character) => `sha256:${character.repeat(64)}`;
const image = (name, character) => ({
	repository: `${publishedPrefix}/${name}`,
	digest: digest(character),
});
const manifest = (images) => ({
	schemaVersion: 1,
	commitSha: sha,
	platform: "linux/amd64",
	images,
});
const release = {
	source: {
		repository: "AgoraIO-Extensions/agent-infra",
		sha,
		releaseRun: 1,
		attempt: 1,
	},
	manifests: {
		"platform-amd64": manifest({
			web: image("web", "1"),
			platformApi: image("platform-api", "2"),
			platformWorker: image("platform-worker", "3"),
			enterpriseDirectorySync: image("enterprise-directory-sync", "4"),
		}),
		"runtime-host": manifest({ runtimeHost: image("agent-runtime-host", "5") }),
		"templates-amd64": manifest({
			codex: image("agent-runtime-codex", "6"),
			claude: image("agent-runtime-claude", "7"),
			opencode: image("agent-runtime-opencode", "8"),
			pi: image("agent-runtime-pi", "9"),
		}),
	},
};

function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "production-render-values-"));
	t.after(() => rmSync(root, { force: true, recursive: true }));
	const environment = "prod";
	const secrets = ".secrets/prod";
	const write = (path, bytes) => {
		const file = join(root, path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			typeof bytes === "string" || Buffer.isBuffer(bytes)
				? bytes
				: JSON.stringify(bytes),
		);
	};
	write("values-prod.yaml", "{}");
	write("values-generic-chart-prod.yaml", "{}");
	write("environments/prod/lane.json", {
		namespace,
		cluster: { kubeSystemUid: "fixture-cluster" },
		images: { pullPrefix, pullSecret: "fixture-pull" },
	});
	write(`${secrets}/secrets.json`, { items: {} });
	write(`${secrets}/material/installation.json`, {
		installationId: "fixture-installation",
	});
	return {
		root,
		write,
		secrets,
		input: { root, environment, release, publishedPrefix },
	};
}

test("production generates complete selected-release Helm values in legacy field order", (t) => {
	const { input } = fixture(t);
	const images = {
		web: `${pullPrefix}/web@${digest("1")}`,
		api: `${pullPrefix}/platform-api@${digest("2")}`,
		worker: `${pullPrefix}/platform-worker@${digest("3")}`,
		directory: `${pullPrefix}/enterprise-directory-sync@${digest("4")}`,
		runtimeHost: {
			repository: `${pullPrefix}/agent-runtime-host`,
			digest: digest("5"),
		},
	};
	const templateReferences = [
		`${pullPrefix}/agent-runtime-codex@${digest("6")}`,
		`${pullPrefix}/agent-runtime-claude@${digest("7")}`,
		`${pullPrefix}/agent-runtime-opencode@${digest("8")}`,
		`${pullPrefix}/agent-runtime-pi@${digest("9")}`,
	];
	const expected = {
		deploymentRelease: release,
		images,
		imageCaches: {
			pullSecret: "fixture-pull",
			images: [
				...templateReferences,
				`${pullPrefix}/agent-runtime-host@${digest("5")}`,
				images.api,
				images.worker,
			],
			groups: templateReferences.map((reference) => [reference, images.worker]),
		},
		postgres: { bootstrapInstallationId: "fixture-installation" },
		chartSecrets: { items: {} },
		configuration: { api: {}, worker: {} },
		directorySource: { files: {} },
	};
	assert.equal(
		renderSelectedProductionValues(input).json,
		`${JSON.stringify(expected)}\n`,
	);
});

function writeRoleModules(write, secrets, releaseScoped) {
	const releaseDirectory = `${secrets}/release-config/${sha}`;
	const selected = releaseScoped ? releaseDirectory : secrets;
	const retained = {
		templateId: "codex",
		imageRepository: `${pullPrefix}/agent-runtime-codex`,
		imageDigest: digest("e"),
	};
	const current = { ...retained, imageDigest: "@@IMAGE_CODEX_DIGEST@@" };
	write("environments/prod/lane.json", {
		namespace,
		cluster: { kubeSystemUid: "fixture-cluster" },
		images: {
			pullPrefix,
			pullSecret: "fixture-pull",
			retainedTemplateReleases: ["d".repeat(40)],
		},
	});
	const digests = {
		CODEX: digest("6"),
		CLAUDE: digest("7"),
		OPENCODE: digest("8"),
		PI: digest("9"),
		RUNTIME_HOST: digest("5"),
		WORKER: digest("3"),
	};
	write(`${selected}/image-bindings.json`, {
		digests,
		bindings: { api: [], worker: [retained] },
	});
	const templates =
		"export const templates = ['@@IMAGE_CODEX_DIGEST@@','@@IMAGE_CLAUDE_DIGEST@@','@@IMAGE_OPENCODE_DIGEST@@','@@IMAGE_PI_DIGEST@@'];\r\n";
	write(
		`${secrets}/config/api/configuration.mjs`,
		`${templates}export const source = '@@AGENT_INFRA_SOURCE_SHA@@';\r\n`,
	);
	write(
		`${secrets}/config/worker/configuration.mjs`,
		templates +
			"const runtime = '@@IMAGE_RUNTIME_HOST_DIGEST@@';\n" +
			`const templateModelBindings=[/*@@IMAGE_BINDINGS@@*/${JSON.stringify(current)}];\n` +
			`const worker = {skillDeliveryImage:"${pullPrefix}/platform-worker@@@IMAGE_WORKER_DIGEST@@"};\n`,
	);
	write(
		`${secrets}/config/worker/worker-network.mjs`,
		"import sessionCapacity from './session-capacity.json' with { type: 'json' };\nexport const network = sessionCapacity;\n",
	);
	write(`${secrets}/config/worker/session-capacity.json`, {
		schemaVersion: 1,
		dnsEgress: { port: 53 },
	});
	write(`${secrets}/config/api/oidc.json`, { corporationId: "fixture" });
	write(`${secrets}/config/api/ldap-secret.json`, "{}");
	write(
		`${secrets}/config/operations/configuration.json`,
		'{"namespace":"@@AGENT_INFRA_NAMESPACE@@"}\n',
	);
	write(`${secrets}/secrets.json`, {
		items: {
			"fixture-secret": { keep: false, keys: { raw: "material/binary" } },
		},
	});
	write(`${secrets}/material/binary`, Buffer.from([0, 255, 10]));
	write("environments/prod/directory-source/configuration.json", "{}\n");
	return { releaseDirectory, retained };
}

test("production values keep retained groups and byte-exact role, operations and directory inputs", (t) => {
	const { input, write, secrets } = fixture(t);
	const { retained } = writeRoleModules(write, secrets, false);
	write(
		`${secrets}/config/api/template-validation-codex.json`,
		'{"fixture":"base"}',
	);
	const result = renderSelectedProductionValues(input);
	const values = JSON.parse(result.json);
	assert.equal(
		Buffer.from(
			values.configuration.api["configuration.mjs"],
			"base64",
		).toString(),
		`export const templates = ['${digest("6")}','${digest("7")}','${digest("8")}','${digest("9")}'];\r\nexport const source = '${sha}';\r\n`,
	);
	assert.equal(values.configuration.api["ldap-secret.json"], undefined);
	assert.equal(
		values.configuration.api["template-validation-codex.json"],
		"eyJmaXh0dXJlIjoiYmFzZSJ9",
	);
	assert.deepEqual(values.imageCaches.groups.at(-1), [
		`${retained.imageRepository}@${retained.imageDigest}`,
		values.images.worker,
	]);
	assert.equal(
		Buffer.from(
			values.configuration.worker["worker-network.mjs"],
			"base64",
		).toString(),
		'const sessionCapacity = {"dnsEgress":{"port":53}};\nexport const network = sessionCapacity;\n',
	);
	assert.deepEqual(values.chartSecrets.items["fixture-secret"], {
		keep: false,
		data: { raw: "AP8K" },
	});
	assert.deepEqual(values.directorySource.files, {
		"configuration.json": "{}\n",
	});
	assert.equal(
		Buffer.from(
			values.configuration.operations["configuration.json"],
			"base64",
		).toString(),
		`{"namespace":"${namespace}"}\n`,
	);
});

test("production validation files use the selected version and pending and selective preflight keep their protocols", (t) => {
	const { input, write, secrets } = fixture(t);
	const { releaseDirectory } = writeRoleModules(write, secrets, true);
	write(
		`${secrets}/config/api/template-validation-opencode.json`,
		'{"fixture":"base"}',
	);
	write(
		`${releaseDirectory}/api/template-validation-codex.json`,
		'{"fixture":"selected"}',
	);
	write(
		`${releaseDirectory}/worker/execution-capacity-profiles.json`,
		'{"fixture":"selected"}',
	);

	assert.throws(
		() => renderSelectedProductionValues(input),
		/^Error: PRODUCTION_RENDER_INPUT_PATH_INVALID$/u,
	);
	const selective = renderSelectedProductionValues(input, {
		allowMissingNonCodex: true,
	});
	assert.deepEqual(selective.missing, [
		"template-validation-claude.json",
		"template-validation-opencode.json",
		"template-validation-pi.json",
	]);
	const values = JSON.parse(selective.json);
	assert.equal(
		values.configuration.api["template-validation-opencode.json"],
		undefined,
	);
	assert.equal(
		Buffer.from(
			values.configuration.api["template-validation-codex.json"],
			"base64",
		).toString(),
		'{"fixture":"selected"}',
	);
	assert.ok(values.configuration.worker["execution-capacity-profiles.json"]);

	const pending = renderSelectedProductionValues(input, { pending: true });
	assert.deepEqual(pending.missing, []);
	const pendingValues = JSON.parse(pending.json);
	assert.equal(
		pendingValues.configuration.api["template-validation-codex.json"],
		undefined,
	);
	assert.equal(
		pendingValues.configuration.api["template-validation-opencode.json"],
		undefined,
	);
	assert.equal(
		pendingValues.configuration.worker["execution-capacity-profiles.json"],
		undefined,
	);

	rmSync(join(input.root, releaseDirectory, "image-bindings.json"));
	write(`${secrets}/image-bindings.json`, {
		bindings: { api: [], worker: [] },
	});
	assert.throws(
		() => renderSelectedProductionValues(input, { pending: true }),
		/^Error: PRODUCTION_RENDER_INPUT_PATH_INVALID$/u,
	);
});

test("the executor preserves the raw generated layer when the App companion is applied last", (t) => {
	const { input, write, secrets } = fixture(t);
	writeRoleModules(write, secrets, true);
	const workerCompanion = Buffer.from(
		"export const deploymentDerivedBindings = true;\n",
	);
	const pending = { pending: true, requireReleaseBindings: true };
	const original = renderSelectedProductionValues(input, pending);
	const executor = renderSelectedProductionValues(
		{ ...input, workerCompanion },
		{ ...pending, workerCompanionInOverlay: true },
	);
	assert.deepEqual(executor, original);
	const installer = renderSelectedProductionValues(
		{ ...input, workerCompanion },
		pending,
	);
	const expected = JSON.parse(executor.json);
	expected.configuration.worker["template-publication.mjs"] =
		workerCompanion.toString("base64");
	assert.equal(installer.json, `${JSON.stringify(expected)}\n`);
});

test("a paired consumer supplies one generated layer to Helm, placement and the publication hook", (t) => {
	const { input, root, write, secrets } = fixture(t);
	const { releaseDirectory } = writeRoleModules(write, secrets, true);
	write(`${secrets}/material/installation.json`, {
		installationId: "33333333-3333-4333-8333-333333333333",
	});
	write(`${releaseDirectory}/api/template-validation-codex.json`, "{}");
	write(`${releaseDirectory}/worker/execution-capacity-profiles.json`, "{}");
	const workerCompanion = Buffer.from(
		"export const deploymentDerivedBindings = true;\n",
	);
	const staged = renderSelectedProductionValues(
		{ ...input, workerCompanion },
		{
			allowMissingNonCodex: true,
			requireReleaseBindings: true,
			workerCompanionInOverlay: true,
		},
	);
	write("values-prod.yaml", productionChartValues());
	write("values-generic-chart-prod.yaml", { replicas: { api: 2 } });
	write("executor.json", staged.json);
	write("executor-missing", staged.missing.join("\n"));
	write("worker.json", {
		configuration: {
			worker: {
				"template-publication.mjs": workerCompanion.toString("base64"),
			},
		},
	});
	write(
		"paired.sh",
		`set -eu
cp "${"$"}{AGENT_INFRA_PRODUCTION_VALUES_FILE:?}" values.json
cp "${"$"}{AGENT_INFRA_PRODUCTION_MISSING_VALIDATIONS_FILE:?}" missing-validations
helm template agent-infra "$1" -n agent-infra --kube-version v1.36.1 -f values-prod.yaml -f values-generic-chart-prod.yaml -f values.json -f worker.json > rendered
cp missing-validations placement-input
cp values.json publication-input
`,
	);
	const env = {
		...process.env,
		AGENT_INFRA_PRODUCTION_VALUES_FILE: join(root, "executor.json"),
		AGENT_INFRA_PRODUCTION_MISSING_VALIDATIONS_FILE: join(
			root,
			"executor-missing",
		),
	};
	const chart = fileURLToPath(new URL("../deploy/ack/chart", import.meta.url));
	const paired = (env) =>
		spawnSync("/bin/bash", ["paired.sh", chart], {
			cwd: root,
			env,
			encoding: "utf8",
		});
	const result = paired(env);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(
		readFileSync(join(root, "publication-input"), "utf8"),
		staged.json,
	);
	assert.equal(
		readFileSync(join(root, "placement-input"), "utf8"),
		staged.missing.join("\n"),
	);
	const manifest = readFileSync(join(root, "rendered"), "utf8");
	assert.match(manifest, /replicas: 2/u);
	assert(manifest.includes(`${pullPrefix}/platform-worker@${digest("3")}`));
	const { configuration } = JSON.parse(staged.json);
	for (const role of ["api", "worker"]) {
		assert(manifest.includes(configuration[role]["configuration.mjs"]));
	}
	assert(!staged.json.includes(workerCompanion.toString("base64")));
	assert.notEqual(
		paired({ ...env, AGENT_INFRA_PRODUCTION_VALUES_FILE: "" }).status,
		0,
	);
});

test("selected production bindings cannot fall back to historical root bindings", (t) => {
	const { input, write, secrets } = fixture(t);
	writeRoleModules(write, secrets, false);
	assert.ok(renderSelectedProductionValues(input, { pending: true }).json);
	assert.throws(
		() =>
			renderSelectedProductionValues(input, {
				pending: true,
				requireReleaseBindings: true,
			}),
		/^Error: PRODUCTION_RENDER_SELECTED_BINDINGS_MISSING$/u,
	);
	writeRoleModules(write, secrets, true);
	assert.ok(
		renderSelectedProductionValues(input, {
			pending: true,
			requireReleaseBindings: true,
		}).json,
	);
	rmSync(
		join(input.root, secrets, "release-config", sha, "image-bindings.json"),
	);
	assert.throws(
		() =>
			renderSelectedProductionValues(input, {
				pending: true,
				requireReleaseBindings: true,
			}),
		/^Error: PRODUCTION_RENDER_SELECTED_BINDINGS_MISSING$/u,
	);
});

test("selected preflight records one safe render failure for diff and deploy", (t) => {
	const { input, root, write, secrets } = fixture(t);
	writeRoleModules(write, secrets, true);
	write("environments/prod/lane.json", {
		namespace,
		cluster: { kubeSystemUid: "fixture-cluster" },
		images: { pullPrefix, pullSecret: "fixture-pull" },
	});
	write(`${secrets}/material/installation.json`, {
		installationId: "fixture-installation",
		namespaceUid: "fixture-namespace",
	});
	const privateRoot = join(root, "agent-infra");
	symlinkSync(root, privateRoot);
	const selected = JSON.parse(
		JSON.stringify(input.release).replaceAll(
			publishedPrefix,
			"ghcr.io/agoraio-extensions/agent-infra",
		),
	);
	write("release.json", selected);
	chmodSync(join(root, "release.json"), 0o600);
	const head = "b".repeat(40);
	for (const directory of ["app/deploy/ack/chart", "chart"]) {
		write(`${directory}/Chart.yaml`, "apiVersion: v2\nname: fixture\n");
		write(`${directory}/files/template-publication.mjs`, "fixture-companion");
	}
	const overlay = join(root, "worker-overlay.json");
	const approvedOverlay = {
		configuration: {
			worker: {
				"template-publication.mjs":
					Buffer.from("fixture-companion").toString("base64"),
			},
		},
	};
	write("worker-overlay.json", approvedOverlay);
	const bin = join(root, "bin");
	write(
		"bin/git",
		`#!/bin/sh
[ "$4" = status ] && exit 0
case "$3" in *app) printf '%s' '${sha}' ;; *) printf '%s' '${head}' ;; esac
`,
	);
	write(
		"bin/kubectl",
		`#!/bin/sh
case "$*" in
 *"kube-system"*) printf '%s' fixture-cluster ;;
 *"get namespace agent-infra"*) printf '%s' '{"metadata":{"uid":"fixture-namespace","labels":{"agent-infra.agora.io/environment":"prod","agent-infra.agora.io/bootstrap-id":"fixture-installation"}}}' ;;
 *"version"*) printf '%s' '{"serverVersion":{"gitVersion":"v1.36.1"}}' ;;
 *) exit 1 ;;
esac
`,
	);
	write(
		"bin/helm",
		"#!/bin/sh\nprintf '%s\\n' 'CHART_LINT_FAILED: private-marker.example' >&2\nexit 1\n",
	);
	for (const name of ["git", "kubectl", "helm"])
		chmodSync(join(bin, name), 0o700);
	const useRetained = () =>
		write("environments/prod/lane.json", {
			namespace,
			cluster: { kubeSystemUid: "fixture-cluster" },
			images: {
				pullPrefix,
				pullSecret: "fixture-pull",
				retainedTemplateReleases: ["fixture-retained"],
			},
		});
	const kubeconfig = join(root, "kubeconfig");
	const config = "synthetic-private-kubeconfig\n";
	writeFileSync(kubeconfig, config, { mode: 0o600 });
	const { dev, ino, ctimeNs: ctime } = lstatSync(kubeconfig, { bigint: true });
	const identity = {
		path: realpathSync(kubeconfig),
		dev,
		ino,
		ctime,
		digest: createHash("sha256").update(config).digest("hex"),
	};
	const diagnose = (command, code, bound = true) => {
		const receipt = { helmCommit: head, steps: [] };
		const context = {
			diagnostics: { enabled: command === "deploy" },
			inputs: { command },
			receipt,
			helm: root,
			source: join(root, "app"),
			work: root,
			log: join(root, "log"),
			lane: { release: namespace, namespace, helmHistoryNamespace: namespace },
			env: {
				PATH: `${bin}:${process.env.PATH}`,
				KUBECONFIG: kubeconfig,
				AGENT_INFRA_KUBECONFIG: kubeconfig,
				AGENT_INFRA_CHART_DIR: join(root, "chart"),
				AGENT_INFRA_RELEASE_FILE: join(root, "release.json"),
				AGENT_INFRA_PUBLICATION_WORKER_VALUES_FILE: overlay,
			},
			selectedProductionRenderer: true,
			...(bound && { productionKubeconfig: { path: kubeconfig, identity } }),
			selectedWorkerCompanion: Buffer.from("fixture-companion"),
			selectedRelease: selected,
		};
		assert.throws(() =>
			preflightManifest(context, join(root, "rendered.yaml")),
		);
		assert.deepEqual(
			receipt.steps.map(({ name, exitCode, stageCode, errorCodes }) => ({
				name,
				exitCode,
				stageCode,
				errorCodes,
			})),
			[
				{
					name: "preflight-manifest",
					exitCode: 1,
					stageCode: "DEPLOY_STAGE_RENDER",
					errorCodes: [code],
				},
			],
		);
		assert.doesNotMatch(
			JSON.stringify(receipt),
			/private-marker\.example|synthetic-private-kubeconfig/u,
		);
	};
	for (const command of ["diff", "deploy"])
		diagnose(command, "CACHE_GROUP_LIMIT_EXCEEDED");
	useRetained();
	for (const command of ["diff", "deploy"])
		diagnose(command, "CHART_LINT_FAILED");
	diagnose("deploy", "DEPLOY_PRODUCTION_RENDER_INPUTS_CHANGED", false);
});

test("production file aliases stay inside their own material and directory source trees", (t) => {
	const { input, root, write, secrets } = fixture(t);
	const secretFile = `${secrets}/material/fixture`;
	const secretAlias = join(root, secrets, "material/alias");
	write(`${secrets}/secrets.json`, {
		items: { fixture: { keys: { data: "material/alias" } } },
	});
	write(secretFile, "synthetic-material\n");
	symlinkSync("fixture", secretAlias);
	const sourceRoot = "environments/prod/directory-source";
	const sourceAlias = join(root, sourceRoot, "alias");
	write(`${sourceRoot}/fixture`, "synthetic-directory\n");
	symlinkSync("fixture", sourceAlias);
	const values = JSON.parse(renderSelectedProductionValues(input).json);
	assert.equal(
		Buffer.from(
			values.chartSecrets.items.fixture.data.data,
			"base64",
		).toString(),
		"synthetic-material\n",
	);
	assert.equal(values.directorySource.files.alias, "synthetic-directory\n");

	const otherMaterial = ".secrets/other/material/fixture";
	write(otherMaterial, "other-environment\n");
	rmSync(secretAlias);
	symlinkSync(join(root, otherMaterial), secretAlias);
	assert.throws(
		() => renderSelectedProductionValues(input),
		/^Error: PRODUCTION_RENDER_INPUT_PATH_INVALID$/u,
	);

	rmSync(secretAlias);
	symlinkSync("fixture", secretAlias);
	rmSync(sourceAlias);
	symlinkSync(join(root, secretFile), sourceAlias);
	assert.throws(
		() => renderSelectedProductionValues(input),
		/^Error: PRODUCTION_RENDER_INPUT_PATH_INVALID$/u,
	);
});

test("production rejects a publication scoped to any preview slot", (t) => {
	const { input } = fixture(t);
	for (const previewSlot of ["p1", "p2"]) {
		const preview = structuredClone(release);
		preview.source.previewSlot = previewSlot;
		preview.manifests["runtime-host"].images.customBase = image(
			"custom-agent-base",
			"5",
		);
		assert.throws(
			() => renderSelectedProductionValues({ ...input, release: preview }),
			/^Error: DEPLOY_RELEASE_INVALID$/u,
		);
	}
});

test("production requires string digests and a string source SHA in the selected receipt", (t) => {
	const { input } = fixture(t);
	const malformedDigest = structuredClone(release);
	malformedDigest.manifests["runtime-host"].images.runtimeHost.digest = [
		digest("5"),
	];
	assert.throws(
		() =>
			renderSelectedProductionValues({ ...input, release: malformedDigest }),
		/^Error: CACHE_RELEASE_DIGEST_INVALID$/u,
	);
	const malformedSha = structuredClone(release);
	malformedSha.source.sha = [sha];
	assert.throws(
		() => renderSelectedProductionValues({ ...input, release: malformedSha }),
		/^Error: DEPLOY_RELEASE_INVALID$/u,
	);
});

test("the selected production receipt rejects a missing family, image or matching App source", (t) => {
	const { input } = fixture(t);
	const changed = (mutate) => {
		const selected = structuredClone(input.release);
		mutate(selected.manifests);
		return () =>
			renderSelectedProductionValues({ ...input, release: selected });
	};
	assert.throws(
		changed((manifests) => {
			delete manifests["runtime-host"];
		}),
		/^Error: CACHE_RELEASE_SOURCE_MISMATCH$/u,
	);
	assert.throws(
		changed((manifests) => {
			delete manifests["templates-amd64"].images.pi;
		}),
		/^Error: CACHE_RELEASE_INCOMPLETE$/u,
	);
	assert.throws(
		changed((manifests) => {
			manifests["templates-amd64"].commitSha = "b".repeat(40);
		}),
		/^Error: CACHE_RELEASE_SOURCE_MISMATCH$/u,
	);
});

test("production ignores retired single-Agent declarations and refuses target files in API inputs", (t) => {
	const { input, write, secrets, root } = fixture(t);
	const expected = renderSelectedProductionValues(input).json;
	const retired =
		"environments/prod/operator/single-agent-template-release.json";
	write(retired, {
		sourceSha: sha,
		binding: {
			schemaVersion: 1,
			revision: "fixture-revision",
			operatorIds: ["01234567-89ab-cdef-0123-456789abcdef"],
			target: {
				schemaVersion: 1,
				releaseId: "fixture-release",
				agentId: "fixture-agent",
				templateId: "codex",
				expectedConfigurationRevision: 1,
				expectedImageDigest: digest("e"),
				targetImageDigest: digest("6"),
			},
		},
	});
	assert.equal(renderSelectedProductionValues(input).json, expected);
	write(retired, "{");
	assert.equal(renderSelectedProductionValues(input).json, expected);
	for (const name of [
		"standard-template-target.json",
		"standard-template-release.json",
	]) {
		const file = `${secrets}/config/api/${name}`;
		write(file, "{}");
		assert.throws(
			() => renderSelectedProductionValues(input),
			/^Error: SINGLE_AGENT_RELEASE_UNSCOPED$/u,
		);
		rmSync(join(root, file));
	}
});

test("production refuses the historical unscoped p1 receipt and accepts a historical production receipt", (t) => {
	const { input } = fixture(t);
	const historical = structuredClone(release);
	historical.manifests["runtime-host"].images.customBase = image(
		"custom-agent-base",
		"a",
	);
	const historicalProduction = { ...input, release: historical };
	assert.deepEqual(
		JSON.parse(renderSelectedProductionValues(historicalProduction).json)
			.deploymentRelease,
		historical,
	);

	const oldP1 = structuredClone(historical);
	oldP1.source.branchSha256 = "b".repeat(64);
	assert.throws(
		() => renderSelectedProductionValues({ ...input, release: oldP1 }),
		/^Error: DEPLOY_RELEASE_INVALID$/u,
	);
});
