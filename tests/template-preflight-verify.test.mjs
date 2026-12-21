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
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
	preflightArchiveSha256 as hashPreflightArchive,
	measurementTupleKey,
} from "../deploy/ack/preflight-attempts.ts";
import {
	pack,
	preflightCapacityInputSha256,
	profileKey,
} from "../deploy/ack/preflight-results.ts";
import { retainedSdkCapacityPlan } from "../deploy/ack/retained-sdk-capacity.ts";
import { adoptTemplateValidationV2 } from "../packages/model-catalog/dist/index.mjs";
import {
	piContainerResources,
	workloadResourceConfigurationHashV1,
} from "../packages/platform-core/src/workload-resource-configuration.ts";
import { fixturePublication } from "./support/production-template-preflight-fixture.mjs";

const entry = fileURLToPath(
	new URL("../deploy/ack/template-preflight-verify.ts", import.meta.url),
);
test("mount verification rejects contradictory commands before inspecting the deployment root", () => {
	const result = spawnSync(
		process.execPath,
		[
			entry,
			"--deployment-root",
			"/synthetic/not-opened",
			"--env",
			"prod",
			"--rendered",
			"/synthetic/not-opened",
			"--verify-capacity-mount",
			"--verify-live",
		],
		{ encoding: "utf8" },
	);
	assert.equal(result.status, 2);
	assert.match(result.stderr, /^PREFLIGHT_CAPACITY_MOUNT_INPUT_INVALID\n$/u);
});

test("a dispatch archive loads read-only commands before the selected SDK dependencies", (t) => {
	const archive = realpathSync(
		mkdtempSync(join(tmpdir(), "preflight-verify-executor-")),
	);
	t.after(() => rmSync(archive, { recursive: true, force: true }));
	const checkout = fileURLToPath(new URL("../", import.meta.url));
	const bundle = execFileSync(
		"git",
		[
			"archive",
			"HEAD",
			"package.json",
			"deploy/ack",
			"deploy/release",
			"packages",
		],
		{
			cwd: checkout,
			maxBuffer: 64 * 1024 * 1024,
		},
	);
	execFileSync("tar", ["-x", "-C", archive], { input: bundle });
	const run = (mode) => {
		const unused = join(archive, "unselected-deployment");
		return spawnSync(
			process.execPath,
			[
				join(archive, "deploy/ack/template-preflight-verify.ts"),
				"--deployment-root",
				unused,
				"--env",
				"prod",
				mode,
				"--rendered",
				join(unused, "rendered.yaml"),
			],
			{ cwd: archive, encoding: "utf8" },
		);
	};
	const dependencies = join(archive, "node_modules");
	mkdirSync(dependencies);
	const install = (name) => {
		cpSync(
			dirname(fileURLToPath(import.meta.resolve(name + "/package.json"))),
			join(dependencies, name),
			{ recursive: true },
		);
	};
	const modes = ["--verify-live", "--verify-capacity-mount"];
	for (const mode of modes) {
		const missing = run(mode);
		assert.ifError(missing.error);
		assert.equal(missing.status, 1);
		assert.equal(missing.stdout, "");
		assert.match(missing.stderr, /Cannot find package 'yaml'/u, mode);
	}
	const verifyUnselectedInput = () => {
		for (const mode of modes) {
			const result = run(mode);
			assert.ifError(result.error);
			assert.deepEqual(
				[result.status, result.stdout, result.stderr],
				[2, "", "template-preflight: TEMPLATE_PREFLIGHT_INPUT_INVALID\n"],
				mode,
			);
		}
	};
	install("yaml");
	verifyUnselectedInput();

	// The real SDK planner loads TypeScript through the archived configuration parser.
	const loadSdkPlanner = () =>
		spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				[
					'import assert from "node:assert/strict";',
					'import { retainedSdkCapacityPlan } from "./deploy/ack/retained-sdk-capacity.ts";',
					'assert.equal(typeof retainedSdkCapacityPlan, "function");',
				].join("\n"),
			],
			{ cwd: archive, encoding: "utf8" },
		);
	const missingSdk = loadSdkPlanner();
	assert.ifError(missingSdk.error);
	assert.deepEqual([missingSdk.status, missingSdk.stdout], [1, ""]);
	assert.match(
		missingSdk.stderr,
		/Cannot find package 'typescript' imported from [^\r\n]+\/deploy\/ack\/configuration-source-preflight\.ts/u,
	);

	install("typescript");
	const sdkPlanner = loadSdkPlanner();
	assert.ifError(sdkPlanner.error);
	assert.deepEqual(
		[sdkPlanner.status, sdkPlanner.stdout, sdkPlanner.stderr],
		[0, "", ""],
	);
	verifyUnselectedInput();
});

const namespace = "agent-infra";
const installation = {
	namespaceUid: "fixture-namespace",
	installationId: "fixture-installation",
};
const capacity = {
	schemaVersion: 1,
	resourceProfileRef: "standard",
	storageSize: "20Gi",
	storageClassName: "fixture-storage",
	resources: {
		requests: { cpu: "100m", memory: "128Mi" },
		limits: { cpu: "1", memory: "2Gi" },
	},
};
const declaration = Buffer.from(JSON.stringify(capacity));
const sdk = "paseo-sdk-pod";
const digest = (char) => `sha256:${char.repeat(64)}`;
const encoded = (bytes) => Buffer.from(bytes).toString("base64");
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const imageRegistry = "registry.invalid/platform";
const templateIds = ["codex", "claude", "opencode", "pi"];
const binding = (templateId, char) => ({
	templateId,
	imageDigest: digest(char),
	driver: templateId === "opencode" ? "acp" : templateId,
	protocol:
		templateId === "codex" ? "openai-responses-v1" : "anthropic-messages-v1",
	imageRepository: `${imageRegistry}/agent-runtime-${templateId}`,
});
const workerDigest = digest("f");
const settings = (templateId) => ({
	modelId: "test-model",
	modelOptionId: "fixture:option",
	configurationRevision: "revision-" + templateId,
	reasoningLevel: "medium",
	runtimeConfigVersion: "1",
});

function git(directory, ...args) {
	return execFileSync("git", ["-C", directory, ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function freeze(directory, commit = true) {
	git(directory, "init", "--quiet", "--template=");
	git(directory, "add", "--all");
	if (commit)
		git(
			directory,
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.invalid",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--quiet",
			"-m",
			"source selection",
		);
	return git(directory, "write-tree");
}

function workerConfiguration(bindings) {
	return [
		"const registry={endpoint:'https://registry.invalid',imageReferencePrefix:'platform'};",
		"const policy={imagePullSecretName:'fixture-pull'};",
		`const templateModelBindings=${JSON.stringify(bindings)};`,
		"export const workloadInput={registry,policy,templateModelBindings};",
	].join("\n");
}

function fixture(t, { session, environment = "prod" } = {}) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "preflight-verify-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const app = join(root, "selected-app");
	const executor = join(root, "executor");
	const bin = join(root, "bin");
	const kubeconfig = join(root, "kubeconfig");
	const commandTrace = join(root, "commands");
	const manifest = join(root, "rendered.yaml");
	const archive = join(root, "archive");
	const verifyInput = join(root, "readback-input.json");
	const ledger = join(root, "attempts.json");
	const secrets = join(root, ".secrets", environment);
	const liveFile = join(root, "worker-live.json");
	const readFailure = join(root, "cluster-failure");
	const drift = join(root, "source-drift");
	function write(file, data, mode = 0o600) {
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		writeFileSync(
			file,
			typeof data === "string" || Buffer.isBuffer(data)
				? data
				: JSON.stringify(data),
			{ mode },
		);
	}
	const exported = (file) =>
		`export * from ${JSON.stringify(new URL("../" + file, import.meta.url).href)};`;
	for (const path of [
		"deploy/ack/workload-capacity.ts",
		"deploy/ack/template-model-preflight.mjs",
		"deploy/ack/networkpolicy-enforcement.mjs",
		"packages/model-catalog/dist/index.mjs",
		"packages/platform-core/src/workload-resource-configuration.ts",
	])
		write(join(app, path), exported(path));
	write(join(app, "package.json"), { name: "fixture-app", type: "module" });
	write(join(app, ".gitignore"), "node_modules\n");
	symlinkSync(
		fileURLToPath(new URL("../node_modules", import.meta.url)),
		join(app, "node_modules"),
		"dir",
	);
	freeze(app);
	const sourceSha = git(app, "rev-parse", "HEAD");
	const namespace =
		environment === "prod"
			? "agent-infra"
			: "agent-infra-preview-" + environment;
	const context = {
		sourceCommit: sourceSha,
		clusterUid: "fixture-cluster",
		namespace,
		...installation,
	};
	const selected = join(secrets, "release-config", sourceSha);
	const profilesFile = join(selected, profileKey);
	const archiveBytes = (profiles) =>
		JSON.stringify({ schemaVersion: 1, sourceSha, profiles });
	const ingress = JSON.stringify({
		apiVersion: "networking.k8s.io/v1",
		kind: "Ingress",
		metadata: { name: "agent-infra-web", namespace },
		spec: { ingressClassName: "fixture-ingress" },
	});
	for (const path of [
		"deploy/ack/template-preflight-mount.ts",
		"deploy/ack/retained-sdk-capacity.ts",
		"deploy/ack/preflight-attempts.ts",
		"deploy/ack/private-input.ts",
		"deploy/ack/production-template-measurement.ts",
		"deploy/ack/template-model-preflight.mjs",
	])
		write(join(executor, path), exported(path));
	const toolTree = freeze(executor, false);
	const current = templateIds.map((id, index) => ({
		...binding(id, String(index + 1)),
		...(id === "codex" && session && { transport: sdk }),
	}));
	const retained = {
		...binding(session ? "codex" : "pi", "a"),
		...(session && { transport: sdk }),
	};
	const workerBindings = [...current, retained];
	const release = fixturePublication(
		sourceSha,
		Object.fromEntries(
			current.map((item) => [item.templateId, item.imageDigest]),
		),
		workerDigest,
		environment === "prod" ? undefined : environment,
	);
	const releaseFile = join(root, "publication.json");
	write(releaseFile, release);
	write(
		join(root, "releases/templates-amd64.json"),
		release.manifests["templates-amd64"],
	);
	write(join(root, "environments", environment, "lane.json"), {
		release: "agent-infra",
		environment,
		namespace,
		source: { sha: sourceSha },
		cluster: { kubeSystemUid: context.clusterUid },
		...(environment !== "prod" && {
			images: {
				pullPrefix: imageRegistry,
				pullSecret: "fixture-pull",
				releasePullPrefix: imageRegistry + "/preview/" + environment,
				retainedTemplateReleases: [],
			},
			standardTemplateRegistry: {
				repositories: ["platform/agent-runtime-codex"],
			},
		}),
	});
	const registry = {
		imagePullSecretName: "fixture-pull",
		currentTemplates: {
			codex: {
				repository: current[0].imageRepository,
				digest: current[0].imageDigest,
			},
		},
		retainedTemplates: [retained],
		requiredRetainedTemplates: [retained],
	};
	write(
		join(root, "scripts/template-placement.mjs"),
		`
		import { pathToFileURL } from "node:url";
		import { join } from "node:path";
		export const templatePlacement = source => import(pathToFileURL(join(source, "deploy/ack/networkpolicy-enforcement.mjs")).href);
	`,
	);
	write(
		join(root, "scripts/image-registry.mjs"),
		`export const pullRepository = (lane, repository) => ${JSON.stringify(imageRegistry)} + "/" + repository.split("/").at(-1);`,
	);
	write(
		join(root, "scripts/standard-template-registry-gate.mjs"),
		`export const registryAdmissionInputs = () => (${JSON.stringify(registry)});`,
	);
	write(
		join(secrets, "config/worker/configuration.mjs"),
		workerConfiguration(workerBindings),
	);
	write(join(secrets, "config/worker/session-capacity.json"), declaration);
	write(join(secrets, "material/installation.json"), installation);
	write(
		join(secrets, "config/api/configuration.mjs"),
		`export const apiInput = ${JSON.stringify({
			templates: current.map((item) => ({
				templateId: item.templateId,
				imageDigest: item.imageDigest,
				configurationRevision: settings(item.templateId).configurationRevision,
				modelBinding: item,
			})),
		})};`,
	);
	write(join(root, "environments", environment, "template-preflight.json"), {
		schemaVersion: 1,
		approvedRelayOrigin: "https://relay.invalid",
		templates: Object.fromEntries(templateIds.map((id) => [id, settings(id)])),
	});
	write(kubeconfig, "synthetic kubeconfig");
	write(ledger, {
		metadata: {
			name: "production-preflight-results",
			uid: "fixture-ledger",
			resourceVersion: "1",
		},
		data: {},
	});
	write(commandTrace, "");
	write(
		join(bin, "kubectl"),
		`#!${process.execPath}
	const fs = require("node:fs");
	const assert = require("node:assert/strict");
	const args = process.argv.slice(2);
	assert.deepEqual(args.splice(0, 3), ["--kubeconfig", ${JSON.stringify(kubeconfig)}, "--request-timeout=30s"]);
	const reply = value => console.log(JSON.stringify(value));
	const output = label => fs.appendFileSync(${JSON.stringify(commandTrace)}, label + "\\n");
	const key = args.slice(0, 3).join(" ");
	switch (key) {
		case "get namespace kube-system":
			output("system");
			return reply({ metadata: { name: "kube-system", uid: fs.existsSync(${JSON.stringify(readFailure)}) ? "other" : ${JSON.stringify(context.clusterUid)} } });
		case ${JSON.stringify("get namespace " + namespace)}:
			output("target");
			if (fs.existsSync(${JSON.stringify(drift)})) fs.appendFileSync(${JSON.stringify(join(app, "package.json"))}, " ");
			return reply({ metadata: { name: ${JSON.stringify(namespace)}, uid: ${JSON.stringify(context.namespaceUid)},
				labels: { "agent-infra.agora.io/bootstrap-id": ${JSON.stringify(context.installationId)} } } });
		case "-n agent-infra-deployer get":
			assert.deepEqual(args.slice(3), ["secret", "production-preflight-results", "-o", "json"]);
			output("ledger");
			return process.stdout.write(fs.readFileSync(${JSON.stringify(ledger)}));
		case ${JSON.stringify("-n " + namespace + " get")}:
			assert.equal(args[3], "pods");
			output("pods");
			return reply({ items: [{ metadata: { name: "fixture-worker", namespace: ${JSON.stringify(namespace)} },
				spec: { containers: [{ name: "platform-worker", env: [] }] },
				status: { conditions: [{ type: "Ready", status: "True" }] } }] });
		case ${JSON.stringify("-n " + namespace + " exec")}:
			assert.deepEqual(args.slice(3, 8), ["fixture-worker", "-c", "platform-worker", "--", "node"]);
			output("worker");
			return process.stdout.write(fs.readFileSync(${JSON.stringify(liveFile)}));
		default:
			output("unexpected");
			process.exit(91);
	}
	`,
		0o700,
	);
	function call(args, overrides = {}) {
		return spawnSync(
			process.execPath,
			[
				entry,
				"--deployment-root",
				root,
				"--env",
				environment,
				"--rendered",
				manifest,
				...args,
			],
			{
				encoding: "utf8",
				timeout: 20_000,
				env: {
					PATH: [bin, process.env.PATH].join(":"),
					HOME: root,
					TMPDIR: root,
					GITHUB_WORKSPACE: executor,
					AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: toolTree,
					GITHUB_SHA: "f".repeat(40),
					AGENT_INFRA_KUBECONFIG: kubeconfig,
					AGENT_INFRA_SOURCE_WORKTREE: app,
					...((session || environment !== "prod") && {
						AGENT_INFRA_RELEASE_FILE: releaseFile,
					}),
					...overrides,
				},
			},
		);
	}
	function protectedTuples() {
		const inputFile = new URL(
			"../deploy/ack/template-preflight-cache-inputs.ts",
			import.meta.url,
		).href;
		const ledgerFile = new URL(
			"../deploy/ack/template-preflight-cache-ledger.ts",
			import.meta.url,
		).href;
		const result = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
			import { readCacheInputs } from ${JSON.stringify(inputFile)};
			import { cacheMeasurementTuples } from ${JSON.stringify(ledgerFile)};
			const input = await readCacheInputs(process.argv[1], "prod", process.argv[2]);
			console.log(JSON.stringify(cacheMeasurementTuples(input, input.sdkPlan.retained)));
		`,
				root,
				manifest,
			],
			{
				encoding: "utf8",
				env: {
					PATH: process.env.PATH,
					HOME: root,
					GITHUB_WORKSPACE: executor,
					AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: toolTree,
					GITHUB_SHA: "f".repeat(40),
					AGENT_INFRA_SOURCE_WORKTREE: app,
					AGENT_INFRA_RELEASE_FILE: releaseFile,
				},
			},
		);
		assert.equal(result.status, 0, result.stderr);
		return JSON.parse(result.stdout);
	}
	const trace = () =>
		readFileSync(commandTrace, "utf8").trim().split("\n").filter(Boolean);
	const render = (profiles) => {
		if (!session) {
			const worker = {
				apiVersion: "apps/v1",
				kind: "Deployment",
				metadata: { name: "agent-infra-worker", namespace },
				spec: {
					template: { spec: { containers: [{ name: "platform-worker" }] } },
				},
			};
			return [ingress, JSON.stringify(worker)].join("\n---\n");
		}
		const path = fileURLToPath(new URL("../deploy/ack/chart", import.meta.url));
		return execFileSync(
			"helm",
			[
				"template",
				namespace,
				path,
				"-n",
				namespace,
				"--kube-version",
				"1.36.0",
				"-f",
				"-",
			],
			{
				encoding: "utf8",
				input: JSON.stringify({
					images: {
						worker: `${imageRegistry}/platform-worker@${workerDigest}`,
					},
					ingress: {
						enabled: true,
						className: "fixture-ingress",
						host: "fixture.invalid",
					},
					agentWorkloadScheduling: { enabled: true, compute: "eci" },
					sessionRuntimeScheduling: {
						enabled: true,
						compute: session,
						retainBothComputes: true,
						manageAdmissionPolicy: true,
					},
					configuration: {
						enabled: true,
						api: { "configuration.mjs": encoded("export {};") },
						worker: {
							"configuration.mjs": encoded(workerConfiguration(workerBindings)),
							"session-capacity.json": encoded(declaration),
							[profileKey.split("/").at(-1)]: encoded(archiveBytes(profiles)),
						},
					},
				}),
			},
		);
	};
	const plan =
		session &&
		retainedSdkCapacityPlan({
			manifest: render([]),
			namespace,
			release,
			workerBindings,
			releaseBinding: current[0],
			registry,
			declaration,
		});
	const files = {};
	function profile(target) {
		const transport = target?.binding?.transport;
		const bytes = JSON.stringify({
			schemaVersion: 1,
			scope: "ack-runtime-capacity",
			sourceCommit: sourceSha,
			imageDigest: target.binding.imageDigest,
			resourceConfigurationHash: target.resourceConfigurationHash,
			storageSize: capacity.storageSize,
			storageClassName: capacity.storageClassName,
			observedResources: capacity.resources,
			maximumConcurrentExecutions: 1,
			submittedAt: 5,
			completedAt: 10,
			terminalStatus: "completed",
			replyMatched: true,
			modelOperationCount: 1,
			...(transport && {
				transport,
				sessionRuntimePlacement: target.policy.sessionRuntimePlacement,
				computeInstanceId: target.sessionCompute + "-fixture",
				observedContainerResources: [
					{
						name: "runtime",
						resources: piContainerResources(capacity.resources, "host"),
					},
					{
						name: "pi-paseo",
						resources: piContainerResources(capacity.resources, "pi"),
					},
				],
			}),
		});
		const hash = sha(bytes);
		const key = `evidence/capacity/${hash}.json`;
		files[key] = encoded(bytes);
		write(join(secrets, key), bytes);
		return {
			schemaVersion: 1,
			imageDigest: target.binding.imageDigest,
			resourceProfileRef: capacity.resourceProfileRef,
			resourceConfigurationHash: target.resourceConfigurationHash,
			maximumConcurrentExecutions: 1,
			conformanceEvidenceHash: hash,
		};
	}
	const rows = [
		...(plan ? [plan.current, ...plan.retained].map(profile) : []),
		...(session === "acs"
			? []
			: current
					.filter((item) => !item.transport)
					.map((binding) =>
						profile({
							binding,
							resourceConfigurationHash:
								workloadResourceConfigurationHashV1(capacity),
						}),
					)),
	];
	write(profilesFile, archiveBytes(rows));
	write(manifest, render(rows));
	const { schemaVersion: _version, ...tuple } = capacity;
	write(liveFile, {
		...tuple,
		namespace,
		ingressClassName: "fixture-ingress",
		profiles: rows,
	});
	const capacityDigest = preflightCapacityInputSha256(
		declaration,
		session === "acs" ? { agent: "eci", session: "acs" } : undefined,
	);
	for (const binding of current) {
		const id = binding.templateId;
		const provenance = {
			templateId: id,
			imageDigest: binding.imageDigest,
			sourceCommit: sourceSha,
			modelId: settings(id).modelId,
			configurationRevision: settings(id).configurationRevision,
			executionId: "fixture-" + id,
			validatedAt: Date.now() - 10_000,
		};
		const candidate = {
			schemaVersion: 1,
			...provenance,
			driver: binding.driver,
			status: "passed",
			evidenceKind: "real-runtime-model",
			validUntil: provenance.validatedAt + 3_600_000,
		};
		const preflight = {
			schemaVersion: binding.transport ? 3 : 2,
			...provenance,
			scope: "isolated-template-real-model",
			terminalStatus: "completed",
			modelFactSource: "protected-driver-journal",
			modelOperationCount: 1,
			validationTarget: context,
			...(binding.transport && {
				transport: sdk,
				transportEvidence: "original-codex-driver-session",
			}),
		};
		const candidateText = JSON.stringify(candidate);
		const preflightText = JSON.stringify(preflight);
		const adopted = adoptTemplateValidationV2({
			candidate,
			context,
			adoptedAt: provenance.validatedAt,
			candidateFileSha256: sha(candidateText),
			preflightFileSha256: sha(preflightText),
		});
		for (const [key, text] of [
			[`api/template-validation-${id}.json`, JSON.stringify(adopted)],
			[`evidence/template-validation/${id}/candidate.json`, candidateText],
			[`evidence/template-validation/${id}/preflight.json`, preflightText],
		]) {
			files[key] = encoded(text);
			write(join(selected, key), text);
		}
	}
	const archiveSnapshot = {
		source: sourceSha,
		capacity: capacityDigest,
		files: {
			...files,
			[profileKey]: encoded(archiveBytes(rows)),
		},
	};
	write(archive, pack(archiveSnapshot, []));
	return {
		root,
		archive,
		verifyInput,
		manifest,
		rows,
		liveFile,
		kubeconfig,
		executor,
		ledger,
		archiveSnapshot,
		secrets,
		sourceSha,
		archiveBytes,
		releaseFile,
		write,
		trace,
		call,
		readFailure,
		drift,
		profilesFile,
		plan,
		toolTree,
		protectedTuples,
	};
}

const mount = "--verify-capacity-mount";
const live = "--verify-live";
const readback = "--ordinary-readback-input";
const mountInvalid = "PREFLIGHT_CAPACITY_MOUNT_INPUT_INVALID";
const ordinaryUnavailable = "DEPLOY_ORDINARY_READBACK_UNAVAILABLE";
function error(result, code) {
	assert.equal(result.status, 2, result.stderr);
	assert.equal(result.stderr, `template-preflight: ${code}\n`);
}

test("unselected SDK mount needs neither an archive nor a Kubernetes target", (t) => {
	const f = fixture(t);
	const success = f.call([mount], {
		AGENT_INFRA_PREFLIGHT_ARCHIVE_FILE: "/nonexistent",
		AGENT_INFRA_KUBECONFIG: "",
	});
	assert.equal(success.status, 0, success.stderr);
	assert.equal(success.stdout, "");
	assert.equal(success.stderr, "");
	assert.deepEqual(f.trace(), []);
});

test("live verification checks the actual Worker capacity and reports only missing retained bindings", (t) => {
	const f = fixture(t);
	const success = f.call([live]);
	assert.equal(success.status, 0, success.stderr);
	assert.match(
		success.stdout,
		/fixture-worker: capacity tuple, resource hash [a-f0-9]{64} and 4 profiles match/u,
	);
	assert.match(
		success.stdout,
		/retained bindings without their selected capacity profile: 1 of 1/u,
	);
	assert.deepEqual(f.trace(), ["system", "target", "pods", "worker"]);
	const current = JSON.parse(readFileSync(f.liveFile, "utf8"));
	f.write(f.liveFile, { ...current, profiles: [] });
	error(f.call([live]), "PREFLIGHT_LIVE_WORKER_CAPACITY_DRIFT");
});

test("preview Worker readback uses the lane's rendered Web Ingress class", (t) => {
	const f = fixture(t, { environment: "p3" });
	const matching = f.call([live]);
	assert.equal(matching.status, 0, matching.stderr);
	const current = JSON.parse(readFileSync(f.liveFile, "utf8"));
	f.write(f.liveFile, { ...current, ingressClassName: "different-ingress" });
	error(f.call([live]), "PREFLIGHT_LIVE_WORKER_CAPACITY_DRIFT");
});

test("production ordinary readback is private and service-account verification never accesses Workers", (t) => {
	const f = fixture(t);
	const env = {
		AGENT_INFRA_PRODUCTION_IDENTITY: "service-account",
		AGENT_INFRA_ORDINARY_READBACK_VERIFY_ENTRY: join(
			f.executor,
			"ordinary-production-readback.ts",
		),
	};
	const refused = f.call([live], env);
	error(refused, ordinaryUnavailable);
	const valid = f.call([live, readback, f.verifyInput], env);
	assert.equal(valid.status, 0, valid.stderr);
	const { schemaVersion: _version, ...policy } = capacity;
	assert.deepEqual(JSON.parse(readFileSync(f.verifyInput, "utf8")), {
		policy: { ...policy, namespace, ingressClassName: "fixture-ingress" },
		profiles: f.rows,
	});
	assert.equal(statSync(f.verifyInput).mode & 0o777, 0o600);
	const original = readFileSync(f.verifyInput);
	error(f.call([live, readback, f.verifyInput], env), ordinaryUnavailable);
	assert.deepEqual(readFileSync(f.verifyInput), original);
	assert.deepEqual(f.trace(), [
		"system",
		"target",
		"system",
		"target",
		"system",
		"target",
	]);
	error(f.call([live, readback, f.verifyInput]), ordinaryUnavailable);
	assert.equal(f.trace().length, 6);
});

test("wrong installation, changed App and wrong current profiles cannot reach Worker verification", async (t) => {
	for (const [name, before, expected, trace] of [
		[
			"cluster",
			(f) => f.write(f.readFailure, "fixture"),
			"PREFLIGHT_CLUSTER_MISMATCH",
			["system"],
		],
		[
			"source",
			(f) => f.write(f.drift, "fixture"),
			"PREFLIGHT_SOURCE_INVALID",
			["system", "target"],
		],
		[
			"current",
			(f) => f.write(f.profilesFile, f.archiveBytes(f.rows.slice(1))),
			"PREFLIGHT_LIVE_CURRENT_CAPACITY_MISSING",
			["system", "target"],
		],
	]) {
		await t.test(name, (t) => {
			const f = fixture(t);
			before(f);
			error(f.call([live]), expected);
			assert.deepEqual(f.trace(), trace);
			assert.equal(existsSync(f.verifyInput), false);
		});
	}
});

for (const session of ["eci", "acs"]) {
	test(
		"the selected " +
			session +
			" SDK mount checks actual archive bytes before live readback",
		(t) => {
			const f = fixture(t, { session });
			const archived = { AGENT_INFRA_PREFLIGHT_ARCHIVE_FILE: f.archive };
			const mountResult = f.call([mount], archived);
			assert.equal(mountResult.status, 0, mountResult.stderr);
			assert.equal(mountResult.stdout, "");
			assert.deepEqual(f.trace(), []);
			for (const edited of [
				{ ...f.archiveSnapshot, source: "9".repeat(40) },
				{ ...f.archiveSnapshot, capacity: "8".repeat(64) },
				{
					...f.archiveSnapshot,
					files: {
						...f.archiveSnapshot.files,
						[profileKey]: encoded("different"),
					},
				},
			]) {
				f.write(f.archive, pack(edited, []));
				error(f.call([mount], archived), mountInvalid);
			}
			const firstKey =
				"evidence/capacity/" + f.rows[0].conformanceEvidenceHash + ".json";
			f.write(
				f.archive,
				pack(
					{
						...f.archiveSnapshot,
						files: { ...f.archiveSnapshot.files, [firstKey]: encoded("{}") },
					},
					[],
				),
			);
			error(f.call([mount], archived), "RETAINED_SDK_CAPACITY_MISSING");
			assert.deepEqual(f.trace(), []);
			const ordinary = {
				AGENT_INFRA_PRODUCTION_IDENTITY: "service-account",
				AGENT_INFRA_ORDINARY_READBACK_VERIFY_ENTRY: join(
					f.executor,
					"ordinary-production-readback.ts",
				),
			};
			const verified = f.call([live, readback, f.verifyInput], ordinary);
			assert.equal(verified.status, 0, verified.stderr);
			assert.deepEqual(
				JSON.parse(readFileSync(f.verifyInput, "utf8")).profiles,
				f.rows,
			);
			assert.deepEqual(f.trace(), ["system", "target"]);
			f.write(join(f.secrets, firstKey), "{}");
			const next = join(f.root, "new-readback");
			error(
				f.call([live, readback, next], ordinary),
				"RETAINED_SDK_CAPACITY_MISSING",
			);
			assert.equal(existsSync(next), false);
			assert.deepEqual(f.trace(), ["system", "target", "system", "target"]);
		},
	);
}

test("both SDK checks require current adoption and allow already valid results with no new measurement", (t) => {
	const f = fixture(t, { session: "acs" });
	const [tuple] = f.protectedTuples();
	const key = measurementTupleKey(tuple);
	const planned = f.plan.retained.find(
		(target) =>
			target.binding.imageDigest === tuple.imageDigest &&
			target.resourceConfigurationHash === tuple.resourceHash,
	);
	assert.ok(planned);
	const row = f.rows.find(
		(row) =>
			row.imageDigest === tuple.imageDigest &&
			row.resourceConfigurationHash === tuple.resourceHash,
	);
	assert.ok(row);
	const proof = join(f.root, "proof.json");
	const tool = {
		sourceSha: "f".repeat(40),
		treeSha: f.toolTree,
		protocolVersion: 1,
	};
	const origin = {
		run: "101",
		attempt: "2",
		planSha256: "d".repeat(64),
		principalRef: "fixture-principal",
		approvalRef: null,
		authorizationRevision: "fixture-policy",
		validationId: "fixture-validation",
		evidenceRef: "fixture-evidence",
		tool,
	};
	f.write(proof, {
		schemaVersion: 2,
		sourceCommit: f.sourceSha,
		run: origin.run,
		attempt: origin.attempt,
		planSha256: origin.planSha256,
		approvalRef: null,
		authorizationRevision: origin.authorizationRevision,
		measurementKeys: [key],
		tool,
	});
	const processEnv = {
		GITHUB_RUN_ID: origin.run,
		GITHUB_RUN_ATTEMPT: origin.attempt,
		AGENT_INFRA_PREFLIGHT_PROTECTION_FILE: proof,
		AGENT_INFRA_PREFLIGHT_ARCHIVE_FILE: f.archive,
		AGENT_INFRA_PRODUCTION_PHASE: "apply",
		AGENT_INFRA_PRODUCTION_IDENTITY: "direct-oidc",
	};
	const expectedMissing = "RETAINED_SDK_CAPACITY_MISSING";
	error(f.call([mount], processEnv), expectedMissing);
	const attemptId = "11111111-1111-4111-8111-111111111111";
	const terminal = {
		outcome: "passed",
		candidateSha256: "e".repeat(64),
		capacitySha256: row.conformanceEvidenceHash,
	};
	const writeLedger = (attempt) => {
		const records = { [key]: { attempts: [attempt] } };
		f.write(f.ledger, {
			metadata: {
				name: "production-preflight-results",
				uid: "fixture-ledger",
				resourceVersion: "1",
			},
			data: {
				"measurement-attempts.v1.gz": encoded(
					gzipSync(JSON.stringify({ schemaVersion: 2, records })),
				),
			},
		});
	};
	const attempt = {
		attemptId,
		startedAt: Date.now() - 10_000,
		origin,
		terminal,
	};
	const adopted = {
		...attempt,
		adoptedArchiveSha256: hashPreflightArchive(f.archiveSnapshot),
	};
	const adoption = join(f.root, "preflight-adoptions", key + ".json");
	f.write(adoption, {
		tuple,
		attemptId: "22222222-2222-4222-8222-222222222222",
	});
	writeLedger(adopted);
	error(f.call([mount], processEnv), expectedMissing);
	f.write(adoption, { tuple, attemptId });
	writeLedger({ ...adopted, origin: { ...origin, run: "102" } });
	error(f.call([mount], processEnv), expectedMissing);

	const verify = (environment, failure, trace) => {
		const before = f.trace().length;
		const observedMount = f.call([mount], environment);
		const observedLive = f.call([live, readback, f.verifyInput], {
			...environment,
			AGENT_INFRA_ORDINARY_READBACK_VERIFY_ENTRY: join(
				f.executor,
				"ordinary-production-readback.ts",
			),
		});
		if (failure) {
			error(observedMount, failure);
			error(observedLive, failure);
			assert.equal(existsSync(f.verifyInput), false);
		} else {
			assert.equal(observedMount.status, 0, observedMount.stderr);
			assert.equal(observedMount.stdout, "");
			assert.equal(observedLive.status, 0, observedLive.stderr);
			assert.deepEqual(
				JSON.parse(readFileSync(f.verifyInput, "utf8")).profiles,
				f.rows,
			);
			rmSync(f.verifyInput);
		}
		assert.deepEqual(f.trace().slice(before), trace);
	};
	const verifyTrace = ["ledger", "system", "target", "ledger"];
	writeLedger(attempt);
	verify(processEnv, expectedMissing, verifyTrace);
	writeLedger(adopted);
	verify(processEnv, undefined, verifyTrace);
	verify(
		{ ...processEnv, AGENT_INFRA_PREFLIGHT_PROTECTION_FILE: "" },
		mountInvalid,
		["system", "target"],
	);

	const originals = join(f.root, "originals.json");
	f.write(originals, { schemaVersion: 1, originals: [] });
	error(
		f.call([mount], {
			...processEnv,
			AGENT_INFRA_RETAINED_SDK_ORIGINALS_FILE: originals,
		}),
		"RETAINED_SDK_CAPACITY_INPUT_DRIFT",
	);

	rmSync(adoption);
	rmSync(proof);
	verify(
		{ ...processEnv, AGENT_INFRA_PREFLIGHT_PROTECTION_FILE: undefined },
		undefined,
		["system", "target"],
	);
});
