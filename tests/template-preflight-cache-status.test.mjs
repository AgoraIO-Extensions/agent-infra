import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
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

const entry = fileURLToPath(
	new URL("../deploy/ack/template-preflight-cache-status.ts", import.meta.url),
);
const resourceImplementation = new URL(
	"../packages/platform-core/src/workload-resource-configuration.ts",
	import.meta.url,
);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sourceSha = "a".repeat(40);
const namespace = "agent-infra";
const installation = {
	namespaceUid: "fixture-namespace",
	installationId: "fixture-install",
};
const context = {
	sourceCommit: sourceSha,
	clusterUid: "fixture-cluster",
	namespace,
	...installation,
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
	{ archiveOnly = false, absentCapacityValidator = false } = {},
) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "cache-status-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const app = join(root, "app");
	const deployment = join(root, "deployment");
	const executor = join(root, "executor");
	const work = join(root, "tmp");
	const bin = join(root, "bin");
	const marker = join(root, "unexpected-command");
	mkdirSync(work);
	function save(file, value, mode = 0o600) {
		mkdirSync(dirname(file), { recursive: true });
		const bytes = typeof value === "string" ? value : JSON.stringify(value);
		writeFileSync(file, bytes, { mode });
		return sha256(bytes);
	}
	const substitute = (path) =>
		`export * from ${JSON.stringify(new URL(path, import.meta.url).href)};`;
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
	save(
		join(executor, "deploy/ack/production-template-measurement.ts"),
		substitute("../deploy/ack/production-template-measurement.ts"),
	);
	save(join(executor, "deploy/ack/template-model-preflight.mjs"), "");
	const importTrace = join(root, "import-trace");
	const measurementFile = join(
		executor,
		"deploy/ack/production-template-measurement.ts",
	);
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
		export function retainedSdkCapacityPlan({ workerBindings }) {
			return { current: { binding: workerBindings[0], sourceSha: ${JSON.stringify(sourceSha)} }, retained: [] };
		}
		export const hasRetainedSdkCapacity = () => true;`,
	);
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
		`export const selectDeployedTemplatePreflightPolicy = () => { throw Error("unexpected selection"); };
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
		`import assert from "node:assert/strict";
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
	save(
		join(deployment, "scripts/deployment-release.mjs"),
		`import { readFileSync } from "node:fs";
		import { join } from "node:path";
		export const environmentLane = () => (${JSON.stringify({ namespace, source: { sha: sourceSha }, cluster: { kubeSystemUid: context.clusterUid } })});
		export const releaseManifest = () => (${JSON.stringify({
			commitSha: sourceSha,
			images: Object.fromEntries(
				bindings
					.slice(0, 4)
					.map((item) => [
						item.templateId,
						{ repository: item.imageRepository, digest: item.imageDigest },
					]),
			),
		})});
		export const deploymentTools = () => (${JSON.stringify({ worktree: app, toolsSha: sourceSha })});
		export const deploymentRelease = () => ({});
		export const imageConfigurationDirectory = (secrets, source) => join(secrets, "release-config", source);
		export const imageConfigurationModule = (secrets, role) => readFileSync(join(secrets, "config", role, "configuration.mjs"), "utf8");`,
	);
	save(
		join(deployment, "scripts/image-registry.mjs"),
		"export const pullRepository = (_lane, repository) => repository;",
	);
	save(
		join(deployment, "scripts/template-placement.mjs"),
		`export const templatePlacement = () => ({
		renderedCodexAcsPlacementV1: () => undefined, admittedSessionComputes: () => ["eci", "acs"],
	});`,
	);
	save(
		join(deployment, "scripts/standard-template-registry-gate.mjs"),
		"export const registryAdmissionInputs = () => ({});",
	);
	const rendered = join(root, "rendered.yaml");
	save(rendered, "kind: Deployment\n");
	save(
		join(bin, "git"),
		`#!/bin/sh
[ "$1" = "--no-optional-locks" ] && [ "$2" = "-C" ] && [ "$3" = "${app}" ] || exec /usr/bin/git "$@"
case "$4:$5" in
	rev-parse:HEAD) echo "${sourceSha}";;
	status:--porcelain) ;;
	*) echo "$*" >> "${marker}"; exit 3;;
esac
`,
		0o700,
	);
	save(
		join(bin, "kubectl"),
		`#!/bin/sh\necho "$*" >> "${marker}"\nexit 3\n`,
		0o700,
	);
	const secrets = join(deployment, ".secrets/prod");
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
		join(deployment, "environments/prod/template-preflight.json"),
		templateSettings,
	);
	const spawn = (args = [], env = {}) =>
		spawnSync(
			process.execPath,
			[
				entry,
				"--deployment-root",
				deployment,
				"--env",
				"prod",
				"--cache-status",
				...args,
			],
			{
				encoding: "utf8",
				env: {
					PATH: `${bin}:/usr/bin:/bin`,
					HOME: root,
					TMPDIR: work,
					GITHUB_WORKSPACE: executor,
					AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: executorTree,
					GITHUB_SHA: sourceSha,
					...env,
				},
			},
		);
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
		save,
		secrets,
		spawn,
		status,
		work,
		expected,
		executor,
		git,
		rendered,
		importTrace,
		measurementFile,
	};
}

test("an unborn protected dispatch reads its trusted index for dual-compute cache status", (t) => {
	const { status, rendered, importTrace } = fixture(t, { archiveOnly: true });
	const result = status(["--rendered", rendered]);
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
