import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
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
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { eciPlacementFieldsV1 } from "../../deploy/ack/networkpolicy-enforcement.mjs";
import {
	measurementTupleKey,
	productionMeasurementAuthorizationRevision,
	productionPreflightCutoverBoundary,
} from "../../deploy/ack/preflight-attempts.ts";
import { profileKey } from "../../deploy/ack/preflight-results.ts";
import { requiredPublishedImages } from "../../deploy/ack/production-render-values.ts";
import {
	piContainerResources,
	workloadResourceConfigurationHashV1,
} from "../../packages/platform-core/src/workload-resource-configuration.ts";

const repository = realpathSync(
	fileURLToPath(new URL("../..", import.meta.url)),
);
const templateIds = ["codex", "claude", "opencode", "pi"];
export const fixturePublishedPrefix = "ghcr.io/agoraio-extensions/agent-infra";

export function fixturePublication(
	sha,
	templateDigests,
	workerDigest,
	previewSlot,
) {
	const manifests = Object.fromEntries(
		Object.entries(requiredPublishedImages).map(([group, images]) => [
			group,
			{
				schemaVersion: 1,
				commitSha: sha,
				platform: "linux/amd64",
				images: Object.fromEntries(
					Object.entries(images).map(([role, name], index) => [
						role,
						{
							repository: fixturePublishedPrefix + "/" + name,
							digest:
								(group === "templates-amd64"
									? templateDigests?.[role]
									: group === "platform-amd64" && role === "platformWorker"
										? workerDigest
										: undefined) ?? "sha256:" + String(index + 1).repeat(64),
						},
					]),
				),
			},
		]),
	);
	if (previewSlot)
		manifests["runtime-host"].images.customBase = {
			repository: fixturePublishedPrefix + "/custom-agent-base",
			digest: "sha256:" + "8".repeat(64),
		};
	return {
		source: {
			sha,
			repository: "AgoraIO-Extensions/agent-infra",
			releaseRun: 42,
			attempt: 1,
			...(previewSlot && { previewSlot, branchSha256: "c".repeat(64) }),
		},
		manifests,
	};
}

const workerDigest = "sha256:" + "b".repeat(64);
const namespace = "agent-infra";
const clusterUid = "fixture-cluster";
const installation = {
	namespaceUid: "fixture-namespace",
	installationId: "11111111-1111-4111-8111-111111111111",
};
const identity = {
	username: "synthetic-runner",
	groups: ["synthetic-production"],
};
const policy = {
	schemaVersion: 1,
	resourceProfileRef: "small",
	storageSize: "20Gi",
	storageClassName: "fixture-essd",
	resources: {
		requests: { cpu: "100m", memory: "128Mi" },
		limits: { cpu: "1", memory: "2Gi" },
	},
	modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
	dnsEgress: [
		{ namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
	],
};
const model = {
	modelId: "fixture",
	modelOptionId: "fixture:model",
	reasoningLevel: "high",
	configurationRevision: "fixture-revision",
	runtimeConfigVersion: "fixture-runtime",
};
const encode = (value) =>
	Buffer.from(
		typeof value === "string" ? value : JSON.stringify(value),
	).toString("base64");

function save(path, value, mode = 0o600) {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileSync(
		path,
		typeof value === "string" ? value : JSON.stringify(value),
		{ mode },
	);
	return path;
}

function stageGit(root, commit = false) {
	const git = (...args) =>
		execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
	git("init", "--quiet", "--template=");
	git("add", "--all");
	const tree = git("write-tree");
	if (!commit) return tree;
	git(
		"-c",
		"user.email=fixture@example.invalid",
		"-c",
		"user.name=Fixture",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"--quiet",
		"-m",
		"Synthetic source",
	);
	return git("rev-parse", "HEAD");
}

const jobFixture = String.raw`
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
const app = process.env.AGENT_INFRA_SOURCE_WORKTREE;
const readApp = file => import(pathToFileURL(join(app, file)).href);
const { prepareDeployedTemplatePreflightJob, renderTemplatePreflightPod, templatePreflightJobCapacityPolicy } = await readApp("deploy/ack/template-model-preflight.mjs");
const { paseoTemplateEvidence } = await readApp("deploy/ack/paseo-template.mjs");
const { workloadResourceConfigurationHashV1 } = await readApp("packages/platform-core/src/workload-resource-configuration.ts");
const { prepareProtectedMeasurement, noteProtectedAdoption } = await import("./deploy/ack/production-template-measurement.ts");
const request = JSON.parse(readFileSync(process.argv[2], "utf8"));
const { job } = request.compute ? prepareDeployedTemplatePreflightJob(request) : request;
const owner = "00000000-0000-4000-8000-000000000001";
const name = "ack-preflight-" + job.templateId + "-" + owner.slice(0, 8);
for (const file of [job.grantPrivateKeyFile, job.runtimeServiceTokenFile])
  if ((statSync(file).mode & 0o777) !== 0o600) process.exit(9);
appendFileSync(process.env.FIXTURE_TASKS, JSON.stringify({
  templateId: job.templateId, imageReference: job.imageReference, transport: job.transport, outputDirectory: job.outputDirectory,
  grant: job.grantPrivateKeyFile, token: job.runtimeServiceTokenFile, sessionCompute: job.sessionRuntimePlacement?.compute ?? "eci",
}) + "\n");
process.stdout.write("SYNTHETIC_SENSITIVE_COMMAND_OUTPUT\n");
if (process.env.FIXTURE_PRESTART_GATE && job.templateId === "codex") {
  const deadline = Date.now() + 30000;
  while (!existsSync(process.env.FIXTURE_PRESTART_GATE) && Date.now() < deadline) await delay(20);
  if (!existsSync(process.env.FIXTURE_PRESTART_GATE)) process.exit(10);
}
const retained = process.env.FIXTURE_RETAINED === "1";
const attempt = retained && await prepareProtectedMeasurement(job, job.validationContext,
  templatePreflightJobCapacityPolicy(job), request.compute?.agent, name, args =>
    execFileSync("kubectl", ["--kubeconfig", job.kubeconfig, "--request-timeout=30s", "-n", "agent-infra-deployer", ...args], { encoding: "utf8" }));
if (process.env.FIXTURE_JOB_RESULT === "unknown" && job.templateId === "claude") process.exit(0);
if (process.env.FIXTURE_JOB_RESULT === "failed" && job.templateId === "claude") {
  if (attempt) await attempt.store.recordTerminal(attempt.tuple, attempt.attemptId, { outcome: "failed" });
  process.stderr.write("SYNTHETIC_SENSITIVE_COMMAND_OUTPUT\nPREFLIGHT_CLEANUP_FAILED\n");
  process.exit(1);
}
mkdirSync(job.outputDirectory, { mode: 0o700 });
const validatedAt = Date.now() - 1000;
const base = { templateId: job.templateId, sourceCommit: job.sourceCommit, imageDigest: job.imageDigest,
  configurationRevision: job.configurationRevision, modelId: job.modelId,
  executionId: attempt ? attempt.validationId : "fixture-" + job.templateId, validatedAt };
const save = (name, value) => writeFileSync(join(job.outputDirectory, name), JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
save("template-validation-" + job.templateId + ".candidate.json", {
  schemaVersion: 1, ...base, driver: job.driver, status: "passed", evidenceKind: "real-runtime-model",
  validUntil: validatedAt + (process.env.FIXTURE_JOB_RESULT === "expired" ? 180000 : 3600000),
});
const transport = job.transport && { transport: job.transport, transportEvidence: paseoTemplateEvidence(job.templateId, job.transport) };
save("template-model-validation.receipt.json", {
  schemaVersion: transport ? 3 : 2, ...transport, ...base, scope: "isolated-template-real-model",
  modelFactSource: "protected-driver-journal", modelOperationCount: 1, terminalStatus: "completed", validationTarget: job.validationContext,
});
const pod = transport && renderTemplatePreflightPod({
  job, owner: "fixture", publicKey: "synthetic", modelConfig: "{}", serviceToken: "synthetic-service-token",
}).pod;
save("runtime-capacity.receipt.json", {
  ...(transport && {
    ...transport, sessionRuntimePlacement: job.sessionRuntimePlacement,
    computeInstanceId: (job.sessionRuntimePlacement?.compute ?? "eci") + "-fixture",
    resourceConfigurationHash: workloadResourceConfigurationHashV1(job),
    observedContainerResources: pod.spec.containers.map(({ name, resources }) => ({ name, resources })),
  }),
  schemaVersion: 1, scope: "ack-runtime-capacity", sourceCommit: job.sourceCommit, imageDigest: job.imageDigest,
  maximumConcurrentExecutions: 1, terminalStatus: "completed", replyMatched: true, modelOperationCount: 1,
  submittedAt: validatedAt - 100, completedAt: validatedAt, observedResources: job.resources,
  storageSize: job.storageSize, storageClassName: job.storageClassName,
});
if (retained && process.env.FIXTURE_JOB_RESULT !== "no-cleanup-receipt") {
  save("owned-resource-identities.json", {
    schemaVersion: 1, kind: "ack-template-owned-resources", templateId: job.templateId,
    owner, sourceCommit: job.sourceCommit, imageDigest: job.imageDigest, namespace: job.namespace,
    resources: ["Pod", "Secret", "PersistentVolumeClaim", "NetworkPolicy", "ServiceAccount"].map(kind => ({
      kind, name, state: "deleted", uid: "synthetic-" + kind,
    })),
  });
}
if (attempt && process.env.FIXTURE_JOB_RESULT !== "no-cleanup-receipt") {
  const hash = file => createHash("sha256").update(readFileSync(join(job.outputDirectory, file))).digest("hex");
  await attempt.store.recordTerminal(attempt.tuple, attempt.attemptId, {
    outcome: "passed", candidateSha256: hash("template-validation-" + job.templateId + ".candidate.json"),
    capacitySha256: hash("runtime-capacity.receipt.json"),
  });
  await noteProtectedAdoption(attempt.tuple, attempt.attemptId);
}
`;

function render(layout, sourceSha, bindings) {
	const workload = "fixture.invalid/platform-worker@" + workerDigest;
	const values = { images: { worker: workload } };
	if (layout !== "ordinary") {
		Object.assign(values, {
			agentWorkloadScheduling: {
				enabled: true,
				compute: layout === "acs" ? "acs" : "eci",
			},
			sessionRuntimeScheduling: {
				enabled: true,
				compute: layout === "acs" ? "acs" : "eci",
				retainBothComputes: layout === "dual",
				manageAdmissionPolicy: true,
			},
		});
	}
	if (layout === "dual") {
		values.configuration = {
			enabled: true,
			api: { "configuration.mjs": encode("export {};") },
			worker: {
				"configuration.mjs": encode(
					`const templateModelBindings=${JSON.stringify(bindings)};\nexport const workloadInput={templateModelBindings};`,
				),
				"session-capacity.json": encode(policy),
				"execution-capacity-profiles.json": encode({
					schemaVersion: 1,
					sourceSha,
					profiles: [],
				}),
			},
		};
	}
	return execFileSync(
		"helm",
		[
			"template",
			namespace,
			"deploy/ack/chart",
			"-n",
			namespace,
			"--kube-version",
			"1.36.0",
			"-f",
			"-",
		],
		{
			cwd: repository,
			input: JSON.stringify(values),
			encoding: "utf8",
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
}

export function productionPreflightFixture(
	t,
	{
		layout = "ordinary",
		oldRelease = true,
		releaseScoped = false,
		historical = false,
		retained = false,
		retainedCount = 2,
		headed = false,
		capacityDecisions = false,
		ignoredCatalog = false,
	} = {},
) {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "current-preflight-command-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const work = join(root, "work");
	const state = join(root, "state");
	const app = join(work, "source");
	const dispatch = join(root, "dispatch");
	const deployment = join(work, "helm", "agent-infra");
	const secrets = join(deployment, ".secrets/prod");
	const bin = join(root, "bin");
	const tasks = join(root, "tasks.jsonl");
	const commands = join(root, "commands.log");
	const kubectlState = join(root, "kubectl.json");
	const entry = join(dispatch, "deploy/ack/production-template-preflight.ts");
	const kubeconfig = save(join(work, "kubeconfig"), "synthetic-kubeconfig");
	const relayKey = save(join(work, "relay"), "synthetic-relay");
	const releaseFile = save(join(work, "release.json"), "{}");
	const proofFile = join(work, "preflight-protection.json");
	const originalsFile = join(work, "retained-sdk-originals.json");
	const capacityFile = "deploy/ack/workload-capacity.ts";
	const decisionTrace = join(root, "capacity-decisions");

	for (const file of [
		"deploy/ack/template-model-preflight.mjs",
		"deploy/ack/template-validation.mjs",
		"deploy/ack/paseo-template.mjs",
		"deploy/ack/workload-capacity.ts",
		"deploy/ack/prepare-template-preflight.ts",
		"deploy/ack/networkpolicy-enforcement.mjs",
		"packages/model-catalog/dist/index.mjs",
		"packages/platform-core/src/workload-resource-configuration.ts",
	])
		save(
			join(app, file),
			`export * from ${JSON.stringify(pathToFileURL(join(repository, file)).href)};`,
		);
	if (capacityDecisions) {
		save(
			join(app, capacityFile),
			`
import { appendFileSync } from "node:fs";
import { validateCapacityBindings as original } from ${JSON.stringify(pathToFileURL(join(repository, capacityFile)).href)};
export * from ${JSON.stringify(pathToFileURL(join(repository, capacityFile)).href)};
export function validateCapacityBindings(...args) {
  appendFileSync(${JSON.stringify(decisionTrace)}, "app\\n");
  if (process.env.FIXTURE_REJECT_CAPACITY === "app") throw new Error("fixture app rejected");
  return original(...args);
}
`,
		);
	}
	save(join(app, "package.json"), { type: "module" });
	save(
		join(app, ".gitignore"),
		ignoredCatalog ? "node_modules\n**/dist/\n" : "node_modules\n",
	);
	symlinkSync(
		join(repository, "node_modules"),
		join(app, "node_modules"),
		"dir",
	);
	const sourceSha = stageGit(app, true);

	for (const dir of ["deploy/ack", "deploy/release"]) {
		cpSync(join(repository, dir), join(dispatch, dir), { recursive: true });
	}
	save(join(dispatch, "package.json"), { type: "module" });
	save(join(dispatch, ".gitignore"), "node_modules\n");
	symlinkSync(
		join(repository, "node_modules"),
		join(dispatch, "node_modules"),
		"dir",
	);
	for (const path of ["packages/platform-core/src", "packages/contracts/src"]) {
		cpSync(join(repository, path), join(dispatch, path), { recursive: true });
	}
	if (capacityDecisions) {
		const file = join(dispatch, capacityFile);
		const implementation = readFileSync(file, "utf8");
		assert.match(implementation, /\n\tassert\(Array\.isArray\(requests\)/u);
		save(
			file,
			'import { appendFileSync } from "node:fs";\n' +
				implementation.replace(
					"\n\tassert(Array.isArray(requests)",
					`
appendFileSync(${JSON.stringify(decisionTrace)}, "dispatch\\n");
if (process.env.FIXTURE_REJECT_CAPACITY === "dispatch") throw new Error("fixture dispatch rejected");
assert(Array.isArray(requests)`,
				),
		);
	}
	save(join(dispatch, "protected-child.mjs"), jobFixture);
	const preload = save(
		join(root, "substitute-spawn.mjs"),
		`
		import subprocess from "node:child_process";
		import { syncBuiltinESMExports } from "node:module";
		const spawn = subprocess.spawn;
		subprocess.spawn = (program, args, opts) => args?.[2] === "--production-job" ?
			spawn(program, [${JSON.stringify(join(dispatch, "protected-child.mjs"))}, args[3]], opts) : spawn(program, args, opts);
		syncBuiltinESMExports();
	`,
	);
	const staged = stageGit(dispatch, headed);
	const tool = {
		sourceSha: headed ? staged : "e".repeat(40),
		treeSha: headed
			? execFileSync("git", ["-C", dispatch, "rev-parse", "HEAD^{tree}"], {
					encoding: "utf8",
				}).trim()
			: staged,
		protocolVersion: 1,
	};
	const metadataFile = save(join(root, "executor-commit.json"), {
		sha: tool.sourceSha,
		tree: { sha: tool.treeSha },
	});
	const images = Object.fromEntries(
		templateIds.map((id, index) => [
			id,
			{
				repository: `${fixturePublishedPrefix}/agent-runtime-${id}`,
				digest: "sha256:" + String(index + 1).repeat(64),
			},
		]),
	);
	const measureIds = layout === "acs" ? ["codex"] : templateIds;
	const bindings = measureIds.map((id) => ({
		templateId: id,
		imageDigest: images[id].digest,
		imageRepository: `fixture.invalid/mirror/${id}`,
		driver: id === "opencode" ? "acp" : id,
		protocol: id === "codex" ? "openai-responses-v1" : "anthropic-messages-v1",
		...(layout !== "ordinary" &&
			id === "codex" && { transport: "paseo-sdk-pod" }),
	}));
	const oldBinding = {
		...bindings[0],
		imageDigest: "sha256:" + "9".repeat(64),
	};
	const retainedLegacy =
		retained && layout === "ordinary"
			? bindings.slice(0, retainedCount).map((binding, index) => ({
					...binding,
					imageDigest: "sha256:" + String(index + 5).repeat(64),
				}))
			: [];
	const workerBindings = [
		...bindings,
		...retainedLegacy,
		...(historical ? [oldBinding] : []),
	];
	const renderedFile = save(
		join(work, "rendered.yaml"),
		render(layout, sourceSha, workerBindings),
	);
	const manifest = {
		schemaVersion: 1,
		commitSha: sourceSha,
		platform: "linux/amd64",
		images,
	};
	save(
		releaseFile,
		fixturePublication(
			sourceSha,
			Object.fromEntries(
				Object.entries(images).map(([id, image]) => [id, image.digest]),
			),
			workerDigest,
		),
	);
	save(join(deployment, "releases/templates-amd64.json"), manifest);
	save(join(deployment, "environments/prod/lane.json"), {
		environment: "prod",
		release: "agent-infra",
		source: { sha: sourceSha },
		namespace,
		cluster: { kubeSystemUid: clusterUid },
		images: { pullSecret: "synthetic-pull" },
	});
	save(join(deployment, "environments/prod/template-preflight.json"), {
		schemaVersion: 1,
		approvedRelayOrigin: "https://relay.example.test",
		placement: eciPlacementFieldsV1("amd64"),
		...(retained && { attempts: 3, retainedConcurrency: 1 }),
		templates: Object.fromEntries(templateIds.map((id) => [id, model])),
	});
	save(join(secrets, "material/installation.json"), installation);
	save(join(secrets, "config/worker/session-capacity.json"), policy);
	save(
		join(secrets, "config/worker/configuration.mjs"),
		`const templateModelBindings=${JSON.stringify(workerBindings)};\n`,
	);
	save(
		join(secrets, "config/api/configuration.mjs"),
		`export const apiInput=${JSON.stringify({
			templates: bindings.map((binding) => ({
				templateId: binding.templateId,
				imageDigest: binding.imageDigest,
				configurationRevision: model.configurationRevision,
				modelBinding: binding,
			})),
		})};`,
	);
	save(
		join(deployment, "scripts/image-registry.mjs"),
		`
		export const pullRepository = (_lane, repository) => repository.replace(${JSON.stringify(fixturePublishedPrefix + "/agent-runtime-")}, "fixture.invalid/mirror/");
		export const templatePreflightPull = (lane, _id, image) => ({
			image: { ...image, repository: pullRepository(lane, image.repository) }, imagePullSecret: lane.images.pullSecret,
		});`,
	);
	save(
		join(deployment, "scripts/template-placement.mjs"),
		`
		export const templatePlacement = () => import(${JSON.stringify(pathToFileURL(join(repository, "deploy/ack/networkpolicy-enforcement.mjs")).href)});`,
	);
	save(
		join(deployment, "scripts/standard-template-registry-gate.mjs"),
		`
		export const registryAdmissionInputs = () => (${JSON.stringify({
			currentTemplates: {
				codex: {
					repository: bindings[0].imageRepository,
					digest: images.codex.digest,
				},
			},
			retainedTemplates: historical ? [oldBinding] : [],
			requiredRetainedTemplates: historical ? [oldBinding] : [],
		})});`,
	);
	const archive = releaseScoped
		? join(secrets, "release-config", sourceSha)
		: join(secrets, "config");
	mkdirSync(archive, { recursive: true, mode: 0o700 });
	let historicalProfile;
	if (historical) {
		const oldSource = "f".repeat(40);
		const resourceConfigurationHash =
			workloadResourceConfigurationHashV1(policy);
		const receipt = JSON.stringify({
			schemaVersion: 1,
			scope: "ack-runtime-capacity",
			sourceCommit: oldSource,
			imageDigest: oldBinding.imageDigest,
			transport: oldBinding.transport,
			resourceConfigurationHash,
			computeInstanceId: "eci-fixture",
			storageSize: policy.storageSize,
			storageClassName: policy.storageClassName,
			submittedAt: 1000,
			completedAt: 2000,
			maximumConcurrentExecutions: 1,
			terminalStatus: "completed",
			replyMatched: true,
			modelOperationCount: 1,
			observedResources: policy.resources,
			observedContainerResources: [
				{
					name: "runtime",
					resources: piContainerResources(policy.resources, "host"),
				},
				{
					name: "pi-paseo",
					resources: piContainerResources(policy.resources, "pi"),
				},
			],
		});
		const conformanceEvidenceHash = createHash("sha256")
			.update(receipt)
			.digest("hex");
		historicalProfile = {
			schemaVersion: 1,
			imageDigest: oldBinding.imageDigest,
			resourceProfileRef: policy.resourceProfileRef,
			resourceConfigurationHash,
			maximumConcurrentExecutions: 1,
			conformanceEvidenceHash,
		};
		const originals = [
			{
				sourceSha: oldSource,
				profile: historicalProfile,
				receipt: encode(receipt),
			},
		];
		if (retained && layout === "dual") {
			const sessionRuntimePlacement = { compute: "acs", architecture: "amd64" };
			const resourceConfigurationHash = workloadResourceConfigurationHashV1({
				...policy,
				sessionRuntimePlacement,
			});
			const acs = JSON.stringify({
				...JSON.parse(receipt),
				sessionRuntimePlacement,
				resourceConfigurationHash,
				computeInstanceId: "acs-fixture",
			});
			const acsHash = createHash("sha256").update(acs).digest("hex");
			const acsProfile = {
				...historicalProfile,
				resourceConfigurationHash,
				conformanceEvidenceHash: acsHash,
			};
			save(join(secrets, "evidence/capacity", acsHash + ".json"), acs);
			originals.push({
				sourceSha: oldSource,
				profile: acsProfile,
				receipt: encode(acs),
			});
		}
		save(
			join(secrets, "evidence/capacity", conformanceEvidenceHash + ".json"),
			receipt,
		);
		save(join(archive, profileKey), {
			schemaVersion: 1,
			sourceSha,
			profiles: originals.map(({ profile }) => profile),
		});
		save(originalsFile, {
			schemaVersion: 1,
			selectedSource: sourceSha,
			revision: 1,
			archiveSha256: "3".repeat(64),
			installation: { clusterUid, namespace, ...installation },
			originals,
		});
	}
	const ledgerFile = join(root, "ledger.json");
	const kubeTool = save(
		join(root, "mock-kubectl.mjs"),
		`
		import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
		const args = process.argv.slice(2);
		const config = JSON.parse(readFileSync(${JSON.stringify(kubectlState)}, "utf8"));
		if (args[0] !== "--kubeconfig" || args[1] !== ${JSON.stringify(kubeconfig)} || args[2] !== "--request-timeout=30s") process.exit(7);
		const request = args.slice(3).join(" ");
		appendFileSync(${JSON.stringify(commands)}, request + "\\n");
		if (process.env.FIXTURE_RENDER_DRIFT === "1" && request.startsWith("get validatingadmissionpolicy")) {
			appendFileSync(${JSON.stringify(renderedFile)}, "\\n# changed fixture render\\n");
		}
		if (request.startsWith("-n agent-infra-deployer patch secret production-preflight-results --type=json --patch-file ")) {
			const file = args[args.indexOf("--patch-file") + 1];
			const [uid, version, patch] = JSON.parse(readFileSync(file, "utf8"));
			const ledger = JSON.parse(readFileSync(${JSON.stringify(ledgerFile)}, "utf8"));
			if (uid.op !== "test" || uid.path !== "/metadata/uid" || uid.value !== ledger.metadata.uid ||
				version.op !== "test" || version.path !== "/metadata/resourceVersion" ||
				version.value !== ledger.metadata.resourceVersion || patch.op !== "add" || patch.path !== "/data") process.exit(7);
			ledger.data = patch.value;
			ledger.metadata.resourceVersion = String(Number(ledger.metadata.resourceVersion) + 1);
			writeFileSync(${JSON.stringify(ledgerFile)}, JSON.stringify(ledger), { mode: 0o600 });
			process.stdout.write("secret/production-preflight-results");
			process.exit(0);
		}
		const output = request === "-n agent-infra-deployer get secret production-preflight-results -o json"
			? JSON.parse(readFileSync(${JSON.stringify(ledgerFile)}, "utf8"))
			: config[request];
		if (output === undefined) {
			process.stderr.write("SYNTHETIC_SENSITIVE_COMMAND_OUTPUT");
			process.exit(8);
		}
		if (output !== null) process.stdout.write(JSON.stringify(output));
	`,
	);
	save(
		join(bin, "kubectl"),
		`#!/bin/sh\nexec "${process.execPath}" "${kubeTool}" "$@"\n`,
		0o700,
	);
	const kube = {
		"auth whoami -o json": { status: { userInfo: identity } },
		"get namespace kube-system -o json": {
			kind: "Namespace",
			metadata: { name: "kube-system", uid: clusterUid },
		},
		[`get namespace ${namespace} -o json`]: {
			kind: "Namespace",
			metadata: {
				name: namespace,
				uid: installation.namespaceUid,
				labels: {
					"agent-infra.agora.io/bootstrap-id": installation.installationId,
				},
			},
		},
		[`get validatingadmissionpolicy ${namespace}-session-image-cache --ignore-not-found -o json`]:
			null,
	};
	save(kubectlState, kube);
	const env = {
		...process.env,
		PATH: bin + ":" + process.env.PATH,
		GITHUB_WORKSPACE: dispatch,
		GITHUB_SHA: tool.sourceSha,
		GITHUB_WORKFLOW_SHA: tool.sourceSha,
		GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_WORKFLOW_REF:
			"AgoraIO-Extensions/agent-infra/.github/workflows/deploy-production.yml@refs/heads/main",
		RUNNER_TEMP: root,
		GITHUB_RUN_ID: "401",
		GITHUB_RUN_ATTEMPT: "2",
		AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: tool.treeSha,
		AGENT_INFRA_PRODUCTION_PHASE: "apply",
		AGENT_INFRA_PRODUCTION_IDENTITY: "direct-oidc",
		AGENT_INFRA_PREFLIGHT_PROTECTION_FILE: proofFile,
		AGENT_INFRA_SOURCE_WORKTREE: app,
		AGENT_INFRA_KUBECONFIG: kubeconfig,
		KUBECONFIG: kubeconfig,
		AGENT_INFRA_RELAY_KEY_FILE: relayKey,
		AGENT_INFRA_STATE_DIR: state,
		FIXTURE_TASKS: tasks,
		FIXTURE_RETAINED: retained ? "1" : "0",
	};
	delete env.AGENT_INFRA_RETAINED_SDK_ORIGINALS_FILE;
	if (historical) env.AGENT_INFRA_RETAINED_SDK_ORIGINALS_FILE = originalsFile;
	delete env.AGENT_INFRA_RELEASE_FILE;
	if (!oldRelease) env.AGENT_INFRA_RELEASE_FILE = releaseFile;
	const output = execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
		import { readCacheInputs } from "./deploy/ack/template-preflight-cache-inputs.ts";
		import { cacheMeasurementTuples } from "./deploy/ack/template-preflight-cache-ledger.ts";
		const inputs = await readCacheInputs(process.argv[1], "prod", process.argv[2]);
		process.stdout.write(JSON.stringify(cacheMeasurementTuples(inputs, ${retained ? "inputs.retained" : "inputs.current"})));
	`,
			deployment,
			renderedFile,
		],
		{ cwd: dispatch, env, encoding: "utf8" },
	);
	const tuples = JSON.parse(output);
	if (!retained) assert.equal(tuples.length, measureIds.length);
	const keys = tuples.map(measurementTupleKey);
	const proof = {
		schemaVersion: 2,
		sourceCommit: sourceSha,
		tool,
		run: "401",
		attempt: "2",
		planSha256: "d".repeat(64),
		approvalRef: null,
		authorizationRevision: productionMeasurementAuthorizationRevision(
			identity.username,
			identity.groups,
		),
		measurementKeys: keys,
	};
	save(proofFile, proof);
	const boundary = {
		boundaryRef: productionPreflightCutoverBoundary,
		evidenceSha256: "f".repeat(64),
		outcome: "no-prior-attempt",
	};
	const writeLedger = (records = {}) =>
		save(ledgerFile, {
			metadata: {
				name: "production-preflight-results",
				uid: "ledger-uid",
				resourceVersion: "1",
			},
			data: {
				"measurement-attempts.v1.gz": gzipSync(
					JSON.stringify({
						schemaVersion: 2,
						records: {
							[keys[0] ?? "e".repeat(64)]: { legacy: boundary },
							...records,
						},
					}),
				).toString("base64"),
			},
		});
	writeLedger();
	const cli = (args) => [
		"--import",
		preload,
		entry,
		"--deployment-root",
		deployment,
		"--env",
		"prod",
		"--rendered",
		renderedFile,
		...(retained ? ["--retained"] : []),
		...args,
	];
	const run = (override = {}, args = []) =>
		spawnSync(process.execPath, cli(args), {
			cwd: dispatch,
			env: { ...env, ...override },
			encoding: "utf8",
			timeout: 90_000,
		});
	const runAsync = (override = {}, args = []) =>
		new Promise((resolve, reject) => {
			const child = spawn(process.execPath, cli(args), {
				cwd: dispatch,
				env: { ...env, ...override },
				timeout: 90_000,
			});
			let stdout = "";
			let stderr = "";
			child.stdout.setEncoding("utf8").on("data", (chunk) => {
				stdout += chunk;
			});
			child.stderr.setEncoding("utf8").on("data", (chunk) => {
				stderr += chunk;
			});
			child.once("error", reject);
			child.once("close", (status) => resolve({ status, stdout, stderr }));
		});
	return {
		root,
		run,
		runAsync,
		runReadOnly(script, args, override = {}) {
			return spawnSync(
				process.execPath,
				[
					join(dispatch, "deploy/ack", script),
					"--deployment-root",
					deployment,
					"--env",
					"prod",
					"--rendered",
					renderedFile,
					...args,
				],
				{
					cwd: dispatch,
					env: { ...env, ...override },
					encoding: "utf8",
					timeout: 90_000,
				},
			);
		},
		metadataFile,
		capacityDecisions: () =>
			existsSync(decisionTrace)
				? readFileSync(decisionTrace, "utf8").trim().split("\n")
				: [],
		readShared: () =>
			JSON.parse(
				execFileSync(
					process.execPath,
					[
						"--input-type=module",
						"-e",
						`
			import { readProtectedProductionTemplatePreflight } from "./deploy/ack/production-template-preflight-inputs.ts";
			const inputs = await readProtectedProductionTemplatePreflight({
				deploymentRoot: process.argv[1], environment: "prod", renderedFile: process.argv[2],
			});
			process.stdout.write(JSON.stringify({
				current: inputs.plan.current.map(target => target.binding.templateId),
				retained: inputs.retainedTargets.map(target => target.binding.templateId),
			}));
		`,
						deployment,
						renderedFile,
					],
					{ cwd: dispatch, env, encoding: "utf8" },
				),
			),
		app,
		dispatch,
		entry,
		archive,
		secrets,
		deployment,
		state,
		proof,
		releaseFile,
		proofFile,
		tuples,
		keys,
		boundary,
		writeLedger,
		kube,
		kubectlState,
		renderedFile,
		relayKey,
		measureIds,
		save,
		originalsFile,
		historicalProfile,
		jobs: () =>
			existsSync(tasks)
				? readFileSync(tasks, "utf8")
						.trimEnd()
						.split("\n")
						.map((line) => JSON.parse(line))
				: [],
		commands: () =>
			existsSync(commands)
				? readFileSync(commands, "utf8").trimEnd().split("\n")
				: [],
	};
}
