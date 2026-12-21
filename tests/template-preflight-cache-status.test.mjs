import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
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
import { projectProductionMeasurement } from "../deploy/ack/production-template-measurement.ts";
import { workloadResourceConfigurationHashV1 } from "../packages/platform-core/src/workload-resource-configuration.ts";

import { fixturePublication } from "./support/production-template-preflight-fixture.mjs";

const repository = fileURLToPath(new URL("../", import.meta.url));
const entryPath = "deploy/ack/template-preflight-cache-status.ts";
let coldDispatch;

function copyDispatch(root) {
	mkdirSync(root, { recursive: true });
	const archive = execFileSync(
		"/usr/bin/git",
		["-C", repository, "archive", "HEAD"],
		{
			maxBuffer: 128 * 1024 * 1024,
		},
	);
	execFileSync("/usr/bin/tar", ["-xf", "-", "-C", root], { input: archive });
	// Use the actual working sources while developing the dispatch command and capacity readers.
	for (const file of [
		"production-preflight-source.ts",
		"template-preflight-cache-inputs.ts",
		"template-preflight-cache-status.ts",
		"retained-capacity.ts",
		"retained-sdk-capacity.ts",
		"retained-sdk-evidence.ts",
	]) {
		const source = join(repository, "deploy/ack", file);
		if (existsSync(source)) cpSync(source, join(root, "deploy/ack", file));
	}
	assert.equal(existsSync(join(root, "node_modules")), false);
}

test.before(() => {
	coldDispatch = realpathSync(mkdtempSync(join(tmpdir(), "cache-dispatch-")));
	copyDispatch(coldDispatch);
});

test.after(() => rmSync(coldDispatch, { recursive: true, force: true }));
const resourceImplementation = new URL(
	"../packages/platform-core/src/workload-resource-configuration.ts",
	import.meta.url,
);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const dispatchSha = "a".repeat(40);
const namespace = "agent-infra";
const installation = {
	namespaceUid: "fixture-namespace",
	installationId: "fixture-install",
};
const policy = {
	schemaVersion: 1,
	resourceProfileRef: "standard",
	storageSize: "20Gi",
	storageClassName: "fixture-storage",
	resources: {
		requests: { cpu: "100m", memory: "128Mi" },
		limits: { cpu: "1", memory: "2Gi", "ephemeral-storage": "1Gi" },
	},
};
const settings = {
	schemaVersion: 1,
	approvedRelayOrigin: "https://relay.invalid",
	templates: {},
};
const ids = ["codex", "claude", "opencode", "pi", "codex"];
const bindings = ids.map((templateId, index) => ({
	templateId,
	imageRepository: `registry.invalid/${templateId}`,
	imageDigest: `sha256:${String(index + 1).repeat(64)}`,
	driver: templateId === "opencode" ? "acp" : templateId,
	protocol:
		templateId === "codex" ? "openai-responses-v1" : "anthropic-messages-v1",
}));

function fixture(
	t,
	{
		archiveOnly = false,
		absentCapacityValidator = false,
		codexOnly = false,
		environment = "prod",
		realSdk = false,
	} = {},
) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "cache-status-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const app = join(root, "app");
	const deployment = join(root, "deployment");
	const executor = join(root, "executor");
	const work = join(root, "tmp");
	const bin = join(root, "bin");
	const marker = join(root, "unexpected-command");
	const legacyImageCalls = join(root, "legacy-image-calls");
	const clusterUid = "fixture-cluster";
	mkdirSync(work);
	function save(file, value, mode = 0o600) {
		mkdirSync(dirname(file), { recursive: true });
		const bytes = typeof value === "string" ? value : JSON.stringify(value);
		writeFileSync(file, bytes, { mode });
		return sha256(bytes);
	}
	const substitute = (path) =>
		`export * from ${JSON.stringify(new URL(path, import.meta.url).href)};`;
	if (realSdk) copyDispatch(executor);
	save(
		join(app, "deploy/ack/workload-capacity.ts"),
		absentCapacityValidator
			? "export {};"
			: substitute("../deploy/ack/workload-capacity.ts"),
	);
	save(
		join(app, "packages/platform-core/src/workload-resource-configuration.ts"),
		`export * from ${JSON.stringify(resourceImplementation.href)};`,
	);
	const importTrace = join(root, "import-trace");
	const measurementFile = join(
		executor,
		"deploy/ack/production-template-measurement.ts",
	);
	if (!realSdk) {
		save(join(executor, "deploy/ack/template-model-preflight.mjs"), "");
		save(
			measurementFile,
			`import { appendFileSync } from "node:fs";
		appendFileSync(${JSON.stringify(importTrace)}, "tool\\n");
		${substitute("../deploy/ack/production-template-measurement.ts")}`,
		);
		save(
			join(executor, "deploy/ack/retained-sdk-capacity.ts"),
			`import { appendFileSync } from "node:fs";
		appendFileSync(${JSON.stringify(importTrace)}, "sdk\\n");
		export function retainedSdkCapacityPlan({ workerBindings, release }) {
			return { current: { binding: workerBindings[0], sourceSha: release.source.sha }, retained: [] };
		}
		export const hasRetainedSdkCapacity = () => true;`,
		);
	}
	const git = (...args) =>
		execFileSync("/usr/bin/git", ["-C", executor, ...args], {
			encoding: "utf8",
		}).trim();
	git("init", "--quiet", "--template=");
	git(
		"-c",
		"core.autocrlf=false",
		"-c",
		"core.filemode=true",
		"add",
		"--force",
		"--all",
	);
	const executorTree = git("write-tree");
	if (!archiveOnly)
		git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.invalid",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--quiet",
			"-m",
			"fixture",
		);
	save(
		join(app, "deploy/ack/template-model-preflight.mjs"),
		realSdk
			? substitute("../deploy/ack/template-model-preflight.mjs")
			: `export const selectDeployedTemplatePreflightPolicy = () => ${
					codexOnly
						? "(" +
							JSON.stringify({
								fields: {
									sessionRuntimePlacement: {
										architecture: "amd64",
										compute: "acs",
									},
								},
								resourceConfigurationHash: workloadResourceConfigurationHashV1({
									...policy,
									sessionRuntimePlacement: {
										architecture: "amd64",
										compute: "acs",
									},
								}),
							}) +
							")"
						: '{ throw Error("unexpected selection"); }'
				};
		export const prepareDeployedTemplatePreflightJob = () => { throw Error("unexpected preparation"); };
		export const templatePreflightJobCapacityPolicy = job => job;`,
	);
	save(
		join(app, "deploy/ack/template-validation.mjs"),
		`import assert from "node:assert/strict";
		import { createHash } from "node:crypto";
		import { readFileSync, statSync } from "node:fs";
		function read(path) {
			assert.equal(statSync(path).mode & 0o777, 0o600);
			return readFileSync(path);
		}
		const hash = value => createHash("sha256").update(value).digest("hex");
			export function assertTemplateCapacityReceipt() {}
			export async function readTemplateValidationAdoptionInputs({ templates }) {
			return templates.map(({ templateId, validationFile, preflightFile }) => {
				const bytes = read(validationFile);
				return { templateId, candidate: JSON.parse(bytes), provenance: {
					candidateFileSha256: hash(bytes), preflightFileSha256: hash(read(preflightFile)),
				} };
			});
		}`,
	);
	save(
		join(app, "packages/model-catalog/dist/index.mjs"),
		realSdk
			? substitute("../packages/model-catalog/dist/index.mjs")
			: `import assert from "node:assert/strict";
		export function parseAdoptedTemplateValidationV2(record, target) {
			assert.deepEqual(record.adoption.target, target);
			return record;
		}
		export function adoptTemplateValidationV2({ candidate, context, adoptedAt, provenance }) {
			return { candidate, adoption: { target: context, adoptedAt, provenance } };
		}`,
	);
	symlinkSync(
		fileURLToPath(new URL("../node_modules", import.meta.url)),
		join(app, "node_modules"),
		"dir",
	);
	const sourceSha = (() => {
		save(join(app, "package.json"), { type: "module" });
		save(join(app, ".gitignore"), "node_modules\n");
		const gitApp = (...args) =>
			execFileSync("/usr/bin/git", ["-C", app, ...args], {
				encoding: "utf8",
			}).trim();
		gitApp("init", "--quiet", "--template=");
		gitApp("add", "--all");
		gitApp(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.invalid",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-qm",
			"selected app",
		);
		return gitApp("rev-parse", "HEAD");
	})();
	const laneNamespace =
		environment === "prod" ? namespace : "agent-infra-preview-" + environment;
	const context = {
		sourceCommit: sourceSha,
		clusterUid,
		namespace: laneNamespace,
		...installation,
	};
	const release = fixturePublication(
		sourceSha,
		Object.fromEntries(
			bindings.slice(0, 4).map((row) => [row.templateId, row.imageDigest]),
		),
		bindings[1].imageDigest,
	);
	const releaseFile = join(root, "publication.json");
	save(releaseFile, release);
	save(
		join(deployment, "releases/templates-amd64.json"),
		release.manifests["templates-amd64"],
	);
	save(join(deployment, "environments", environment, "lane.json"), {
		release: "agent-infra",
		environment,
		namespace: laneNamespace,
		cluster: { kubeSystemUid: clusterUid },
		source: { sha: sourceSha },
		...(environment !== "prod" && {
			images: {
				pullPrefix: "registry.invalid/project",
				pullSecret: "fixture-pull",
			},
		}),
	});
	if (environment !== "prod")
		mkdirSync(join(app, "deploy/ack/chart"), { recursive: true });
	save(
		join(deployment, "scripts/deployment-release.mjs"),
		`import { writeFileSync } from "node:fs";
		writeFileSync(${JSON.stringify(legacyImageCalls)}, "unexpected import");
		throw new Error("obsolete deployment release reader");`,
	);
	save(
		join(deployment, "scripts/image-registry.mjs"),
		`export const pullRepository = (_lane, repository) => "registry.invalid/" +
			repository.split("/").at(-1).replace("agent-runtime-", "");`,
	);
	save(
		join(deployment, "scripts/template-placement.mjs"),
		`export const templatePlacement = () => ({
		renderedCodexAcsPlacementV1: () => ${codexOnly ? '({ agent: "eci", session: "acs" })' : "undefined"}, admittedSessionComputes: () => ${JSON.stringify(codexOnly && !realSdk ? ["acs"] : ["eci", "acs"])},
	});`,
	);
	save(
		join(deployment, "scripts/standard-template-registry-gate.mjs"),
		"export const registryAdmissionInputs = () => ({});",
	);
	const rendered = join(root, "rendered.yaml");
	save(rendered, "kind: Deployment\n");
	save(
		join(bin, "kubectl"),
		`#!/bin/sh\necho "$*" >> "${marker}"\nexit 3\n`,
		0o700,
	);
	const secrets = join(deployment, ".secrets", environment);
	const archive = join(secrets, "release-config", sourceSha);
	const installationFile = join(secrets, "material/installation.json");
	save(installationFile, installation);
	const capacityHash = save(
		join(secrets, "config/worker/session-capacity.json"),
		policy,
	);
	save(
		join(secrets, "config/worker/configuration.mjs"),
		`const templateModelBindings=${JSON.stringify(bindings)};\n`,
	);
	const profiles = bindings.map(({ imageDigest }) => {
		const measurement = JSON.stringify({
			schemaVersion: 1,
			scope: "ack-runtime-capacity",
			imageDigest,
			maximumConcurrentExecutions: 1,
			storageSize: policy.storageSize,
			storageClassName: policy.storageClassName,
			observedResources: policy.resources,
			terminalStatus: "completed",
			replyMatched: true,
			modelOperationCount: 1,
			submittedAt: 1_000,
			completedAt: 2_000,
		});
		const hash = sha256(measurement);
		save(join(secrets, "evidence/capacity", `${hash}.json`), measurement);
		return {
			schemaVersion: 1,
			imageDigest,
			resourceProfileRef: policy.resourceProfileRef,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
			maximumConcurrentExecutions: 1,
			conformanceEvidenceHash: hash,
		};
	});
	save(join(archive, "worker/execution-capacity-profiles.json"), {
		schemaVersion: 1,
		sourceSha,
		profiles,
	});
	const templateSettings = { ...settings, templates: {} };
	const apiTemplates = bindings
		.slice(0, 4)
		.map(({ templateId, imageDigest, driver, protocol }) => {
			const configurationRevision = `revision-${templateId}`;
			templateSettings.templates[templateId] = {
				configurationRevision,
				modelId: `model-${templateId}`,
			};
			const candidate = { templateId, sourceCommit: sourceSha, imageDigest };
			const directory = join(
				archive,
				"evidence/template-validation",
				templateId,
			);
			const candidateFileSha256 = save(
				join(directory, "candidate.json"),
				candidate,
				0o644,
			);
			const preflightFileSha256 = save(
				join(directory, "preflight.json"),
				{ imageDigest },
				0o644,
			);
			save(join(archive, "api", `template-validation-${templateId}.json`), {
				candidate,
				adoption: {
					target: context,
					adoptedAt: 2_000,
					provenance: { candidateFileSha256, preflightFileSha256 },
				},
			});
			return {
				templateId,
				imageDigest,
				configurationRevision,
				modelBinding: { templateId, imageDigest, driver, protocol },
			};
		});
	save(
		join(secrets, "config/api/configuration.mjs"),
		`throw new Error("configuration must never execute"); export const apiInput = ${JSON.stringify({ templates: apiTemplates })};`,
	);
	save(
		join(deployment, "environments", environment, "template-preflight.json"),
		templateSettings,
	);
	const spawn = (
		args = [],
		env = {},
		dispatch = realSdk ? executor : coldDispatch,
	) => {
		const result = spawnSync(
			process.execPath,
			[
				join(dispatch, entryPath),
				"--deployment-root",
				deployment,
				"--env",
				environment,
				"--cache-status",
				...args,
			],
			{
				encoding: "utf8",
				env: {
					PATH: `${bin}:/usr/bin:/bin`,
					HOME: root,
					TMPDIR: work,
					GITHUB_WORKSPACE: environment === "p1" ? app : executor,
					AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: executorTree,
					GITHUB_SHA: environment === "p1" ? sourceSha : dispatchSha,
					AGENT_INFRA_SOURCE_WORKTREE: app,
					...(environment === "p1" && {
						GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
						GITHUB_REF: "refs/heads/main",
						GITHUB_REF_PROTECTED: "true",
						AGENT_INFRA_CHART_DIR: join(app, "deploy/ack/chart"),
					}),
					...(realSdk && { AGENT_INFRA_RELEASE_FILE: releaseFile }),
					...env,
				},
			},
		);
		assert.equal(existsSync(legacyImageCalls), false);

		return result;
	};
	const status = (...args) => {
		const result = spawn(...args);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stderr, "");
		return JSON.parse(result.stdout);
	};
	const expected = bindings.map(
		({ templateId, imageDigest, driver, protocol }) =>
			projectProductionMeasurement(
				{
					templateId,
					imageDigest,
					driver,
					protocol,
					sourceCommit: sourceSha,
					approvedRelayOrigin: settings.approvedRelayOrigin,
					...templateSettings.templates[templateId],
				},
				context,
				policy,
			),
	);
	return {
		archive,
		capacityHash,
		installationFile,
		marker,
		legacyImageCalls,
		releaseFile,
		save,
		secrets,
		spawn,
		status,
		work,
		expected,
		executor,
		executorTree,
		deployment,
		git,
		rendered,
		importTrace,
		measurementFile,
	};
}

test("an unborn protected dispatch reads its trusted index for dual-compute cache status", (t) => {
	const { status, spawn, rendered, importTrace, releaseFile, marker } = fixture(
		t,
		{ archiveOnly: true },
	);
	const args = ["--rendered", rendered];
	const missing = spawn(args);
	assert.equal(missing.status, 2, missing.stderr);
	assert.equal(missing.stdout, "");
	assert.equal(missing.stderr, "TEMPLATE_PREFLIGHT_STATUS_UNAVAILABLE\n");
	assert.equal(existsSync(marker), false);
	assert.equal(readFileSync(importTrace, "utf8"), "tool\nsdk\n");
	rmSync(importTrace);
	const result = status(args, { AGENT_INFRA_RELEASE_FILE: releaseFile });
	assert.deepEqual(
		[result.current, result.retained, result.protectedToolProtocolVersion],
		[true, true, 1],
	);
	assert.equal(readFileSync(importTrace, "utf8"), "tool\nsdk\n");
});

test("legacy cache reads without a selected dispatch do not import a protected tool", (t) => {
	const { status, importTrace } = fixture(t);
	const result = status([], { AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: "" });
	assert.deepEqual([result.current, result.retained], [true, true]);
	assert.equal(result.measurementTuples, undefined);
	assert.equal(existsSync(importTrace), false);
});

test("a trusted legacy dispatch runner may predate the measurement tool", (t) => {
	const { status, git, importTrace, measurementFile } = fixture(t, {
		archiveOnly: true,
	});
	rmSync(measurementFile);
	git("add", "--all");
	const result = status([], {
		AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: git("write-tree"),
	});
	assert.deepEqual([result.current, result.retained], [true, true]);
	assert.equal(result.measurementTuples, undefined);
	assert.equal(existsSync(importTrace), false);
});

test("dirty dispatch sources are rejected before importing either protected module", (t) => {
	for (const dirty of ["index", "worktree", "untracked", "missing", "flags"]) {
		const f = fixture(t, { archiveOnly: true });
		if (dirty === "untracked")
			writeFileSync(join(f.executor, "untracked.mjs"), "");
		else if (dirty === "missing") rmSync(f.measurementFile);
		else if (dirty === "flags")
			f.git(
				"update-index",
				"--assume-unchanged",
				"deploy/ack/production-template-measurement.ts",
			);
		else {
			writeFileSync(
				f.measurementFile,
				readFileSync(f.measurementFile, "utf8") + "\n// drift\n",
			);
			if (dirty === "index") f.git("add", "--all");
		}
		const failed = f.spawn(["--rendered", f.rendered]);
		assert.equal(failed.status, 2, dirty);
		assert.equal(failed.stdout, "", dirty);
		assert.equal(
			failed.stderr,
			"TEMPLATE_PREFLIGHT_STATUS_UNAVAILABLE\n",
			dirty,
		);
		assert.equal(existsSync(f.importTrace), false, dirty);
	}
});

test("a selected App without its capacity validator cannot fall back to dispatch code", (t) => {
	const { spawn } = fixture(t, { absentCapacityValidator: true });
	const failed = spawn();
	assert.equal(failed.status, 2, failed.stdout);
	assert.equal(failed.stdout, "");
	assert.equal(failed.stderr, "TEMPLATE_PREFLIGHT_STATUS_UNAVAILABLE\n");
});

test("cache status preserves protected current and retained force selections and the evidence inventory", (t) => {
	const { capacityHash, marker, secrets, status, work, expected } = fixture(t);
	const hit = status();
	assert.deepEqual(
		[hit.sameInstallation, hit.current, hit.retained, hit.releaseScoped],
		[true, true, true, true],
	);
	assert.equal(hit.capacityInputSha256, capacityHash);
	assert.equal(hit.protectedToolProtocolVersion, 1);
	assert.deepEqual(hit.measurementTuples, []);
	assert.equal(Object.keys(hit.files).length, 18);
	const reads = Object.values(hit.files).map((path) =>
		sha256(readFileSync(join(secrets, path))),
	);
	assert.deepEqual(status(["--force"]), {
		...hit,
		measurementTuples: expected.slice(4),
	});
	assert.deepEqual(status([], { AGENT_INFRA_PREFLIGHT_FORCE_RETAINED: "1" }), {
		...hit,
		measurementTuples: expected.slice(4),
	});
	assert.deepEqual(status([], { AGENT_INFRA_PREFLIGHT_FORCE_CURRENT: "1" }), {
		...hit,
		measurementTuples: expected.slice(0, 4),
	});
	assert.deepEqual(
		status(["--force"], { AGENT_INFRA_PREFLIGHT_FORCE_CURRENT: "1" }),
		{ ...hit, measurementTuples: expected },
	);
	assert.deepEqual(
		Object.values(hit.files).map((path) =>
			sha256(readFileSync(join(secrets, path))),
		),
		reads,
	);
	assert.deepEqual(readdirSync(work), []);
	assert.equal(existsSync(marker), false);
});

test("replacement installations remeasure and malformed inputs do not leak data", (t) => {
	const { installationFile, marker, save, spawn, status, work, expected } =
		fixture(t);
	save(installationFile, { ...installation, namespaceUid: "replacement" });
	const miss = status();
	assert.deepEqual(
		[miss.sameInstallation, miss.current, miss.retained],
		[false, false, false],
	);
	assert.deepEqual(
		miss.measurementTuples,
		expected.map((tuple) => ({ ...tuple, namespaceUid: "replacement" })),
	);
	save(installationFile, "SYNTHETIC_CANARY invalid JSON");
	const failed = spawn();
	assert.equal(failed.status, 2);
	assert.equal(failed.stdout, "");
	assert.equal(failed.stderr, "TEMPLATE_PREFLIGHT_STATUS_UNAVAILABLE\n");
	assert.deepEqual(readdirSync(work), []);
	assert.equal(existsSync(marker), false);
});

function markedFixture(f, { scoped, codexOnly = false, sdk = false }) {
	const { archive, save, secrets } = f;
	const apiFile = join(secrets, "config/api/configuration.mjs");
	const active = bindings
		.slice(0, codexOnly ? 1 : 4)
		.map((row) =>
			row.templateId === "codex" && sdk
				? { ...row, transport: "paseo-sdk-pod" }
				: row,
		);
	const digests = Object.fromEntries(
		active.map((row) => [row.templateId.toUpperCase(), row.imageDigest]),
	);
	const text = readFileSync(apiFile, "utf8");
	const apiInput = JSON.parse(
		text.slice(
			text.indexOf("export const apiInput = ") +
				"export const apiInput = ".length,
			-1,
		),
	);
	if (codexOnly) apiInput.templates = apiInput.templates.slice(0, 1);
	const api = JSON.stringify(apiInput)
		.replaceAll(bindings[0].imageDigest, "@@IMAGE_CODEX_DIGEST@@")
		.replace(
			/("protocol":"openai-responses-v1")/u,
			"$1/*@@IMAGE_CODEX_TRANSPORT@@*/",
		);
	save(
		apiFile,
		`throw Error("unused synthetic module"); export const apiInput = ${api}; // @@AGENT_INFRA_INSTALLATION_ID@@`,
	);
	const rows = active.map((row) => ({
		...row,
		imageDigest: `@@IMAGE_${row.templateId.toUpperCase()}_DIGEST@@`,
	}));
	save(
		join(secrets, "config/worker/configuration.mjs"),
		`const templateModelBindings=[/*@@IMAGE_BINDINGS@@*/${JSON.stringify(rows).slice(1)};\n// @@IMAGE_REGISTRY_PREFIX@@`,
	);
	const pins = {
		digests,
		bindings: {
			api: scoped ? active.slice(0, 1) : [],
			worker: codexOnly ? [] : bindings.slice(4),
		},
	};
	save(join(scoped ? archive : secrets, "image-bindings.json"), pins);
	return pins;
}

test("production reads marked modules and evidence from the selected release without private image methods", (t) => {
	const f = fixture(t);
	const original = f.status();
	const pins = markedFixture(f, { scoped: true });
	f.save(join(f.secrets, "image-bindings.json"), "synthetic invalid base pins");
	assert.deepEqual(f.status(), original);
	f.save(join(f.secrets, "image-bindings.json"), pins);
	rmSync(join(f.archive, "image-bindings.json"));
	const failure = f.spawn();
	assert.equal(failure.status, 2);
	assert.equal(failure.stdout, "");
	assert.equal(failure.stderr, "TEMPLATE_PREFLIGHT_STATUS_UNAVAILABLE\n");
	assert.equal(existsSync(f.marker), false);
});

test("a production base cache keeps legacy inline Codex, public Registry and base evidence", (t) => {
	const f = fixture(t);
	markedFixture(f, { scoped: false });
	for (const part of ["api", "worker"])
		cpSync(join(f.archive, part), join(f.secrets, "config", part), {
			recursive: true,
		});
	cpSync(join(f.archive, "evidence"), join(f.secrets, "evidence"), {
		recursive: true,
	});
	rmSync(f.archive, { recursive: true });
	const hit = f.status();
	assert.deepEqual(
		[hit.current, hit.retained, hit.releaseScoped],
		[true, true, false],
	);
	assert.equal(
		hit.files["api/template-validation-codex.json"],
		"config/api/template-validation-codex.json",
	);
	assert.equal(
		hit.files["evidence/template-validation/codex/candidate.json"],
		"evidence/template-validation/codex/candidate.json",
	);
	assert.equal(existsSync(f.marker), false);
});

test("the production cache-status command accepts a single Codex SDK binding from the selected render", (t) => {
	const f = fixture(t, { codexOnly: true });
	markedFixture(f, { scoped: true, codexOnly: true, sdk: true });
	const hit = f.status(["--rendered", f.rendered], {
		AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: "",
	});
	assert.equal(hit.codexOnly, true);
	assert.equal(hit.sameInstallation, true);
	assert.equal(hit.releaseScoped, true);
	assert.equal(existsSync(f.marker), false);
});

test("p1 cache status reads historical configuration with its protected tools", (t) => {
	const f = fixture(t, { environment: "p1" });
	const hit = f.status();
	assert.deepEqual([hit.current, hit.retained], [true, true]);
	assert.equal(existsSync(f.legacyImageCalls), false);
});

test("the real dual-compute command requires its own protected SDK tools and projects both computes", (t) => {
	const f = fixture(t, { archiveOnly: true, codexOnly: true, realSdk: true });
	markedFixture(f, { scoped: true, codexOnly: true, sdk: true });
	const binding = { ...bindings[0], transport: "paseo-sdk-pod" };
	f.save(
		join(f.deployment, "scripts/standard-template-registry-gate.mjs"),
		`
		export function registryAdmissionInputs() {
			return ${JSON.stringify({
				currentTemplates: {
					codex: {
						repository: binding.imageRepository,
						digest: binding.imageDigest,
					},
				},
				retainedTemplates: [],
				requiredRetainedTemplates: [],
			})};
		}
	`,
	);
	const values = {
		images: {
			worker: `registry.invalid/platform-worker@${bindings[1].imageDigest}`,
		},
		agentWorkloadScheduling: { enabled: true, compute: "eci" },
		sessionRuntimeScheduling: {
			enabled: true,
			compute: "acs",
			retainBothComputes: true,
			manageAdmissionPolicy: true,
		},
		configuration: {
			enabled: true,
			api: {
				"configuration.mjs": Buffer.from("export {};").toString("base64"),
			},
			worker: {
				"configuration.mjs": Buffer.from(
					`const registry = {endpoint:"https://registry.invalid",imageReferencePrefix:"platform"};
					const policy = {imagePullSecretName:"fixture-pull"};
					const templateModelBindings = ${JSON.stringify([binding])};
					export const workloadInput = {registry,policy,templateModelBindings};`,
				).toString("base64"),
				"session-capacity.json": Buffer.from(JSON.stringify(policy)).toString(
					"base64",
				),
			},
		},
	};
	const helm = spawnSync(
		"helm",
		[
			"template",
			namespace,
			join(repository, "deploy/ack/chart"),
			"-n",
			namespace,
			"--kube-version",
			"1.36.0",
			"-f",
			"-",
		],
		{ input: JSON.stringify(values), encoding: "utf8" },
	);
	assert.equal(helm.status, 0, helm.stderr);
	f.save(f.rendered, helm.stdout);
	const args = ["--rendered", f.rendered];
	f.save(join(f.work, "executor-commit.json"), {
		sha: dispatchSha,
		tree: { sha: f.executorTree },
	});
	const workflow = {
		RUNNER_TEMP: f.work,
		GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_WORKFLOW_SHA: dispatchSha,
		GITHUB_WORKFLOW_REF:
			"AgoraIO-Extensions/agent-infra/.github/workflows/deploy-production.yml@refs/heads/main",
		AGENT_INFRA_PRODUCTION_PHASE: "plan",
	};
	const unavailable = (result) => {
		assert.equal(result.status, 2, result.stderr);
		assert.equal(result.stdout, "");
		assert.equal(result.stderr, "TEMPLATE_PREFLIGHT_STATUS_UNAVAILABLE\n");
	};
	// The cold reader itself can load without dependencies, but selected SDK planning still needs its own.
	unavailable(f.spawn(args, workflow));
	const modules = join(f.executor, "node_modules");
	mkdirSync(modules);
	symlinkSync(
		realpathSync(join(repository, "node_modules/yaml")),
		join(modules, "yaml"),
		"dir",
	);
	unavailable(f.spawn(args, workflow));
	symlinkSync(
		realpathSync(join(repository, "node_modules/typescript")),
		join(modules, "typescript"),
		"dir",
	);
	const status = f.status(args, workflow);
	assert.equal(status.protectedToolProtocolVersion, 1);
	assert.equal(status.codexOnly, true);
	assert.deepEqual(
		status.measurementTuples.map((tuple) => [
			tuple.templateId,
			tuple.imageDigest,
			tuple.agentCompute,
			tuple.sessionCompute,
		]),
		[
			["codex", binding.imageDigest, "eci", "acs"],
			["codex", binding.imageDigest, "eci", "eci"],
		],
	);
	assert.deepEqual(
		status.measurementTuples.map((tuple) => tuple.resourceHash),
		[
			workloadResourceConfigurationHashV1({
				...policy,
				sessionRuntimePlacement: { compute: "acs", architecture: "amd64" },
			}),
			workloadResourceConfigurationHashV1(policy),
		],
	);
	assert.equal(existsSync(f.marker), false);

	const evidenceModule = join(
		f.executor,
		"deploy/ack/retained-sdk-evidence.ts",
	);
	const source = readFileSync(evidenceModule, "utf8");
	// Start the unchanged reader while independently exercising changes in the selected tool tree.
	rmSync(evidenceModule);
	unavailable(f.spawn(args, {}, coldDispatch));
	f.save(
		evidenceModule,
		`${source}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(f.marker)}, "unexpected evidence import");\n`,
		0o644,
	);
	unavailable(f.spawn(args, {}, coldDispatch));
	assert.equal(f.executorTree, f.git("write-tree"));
	assert.equal(existsSync(f.marker), false);
});
