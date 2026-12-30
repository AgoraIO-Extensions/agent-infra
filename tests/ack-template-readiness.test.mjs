import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import {
	chmod,
	lstat,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	realpath,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { cacheIdForTemplatePreflight } from "../deploy/ack/prepare-template-preflight.ts";
import { readInitialTrialMaterial } from "../deploy/ack/preview-deploy-materials.ts";
import {
	checkInitialGrant,
	checkInitialSigner,
	initialMeasurement,
	runInitialMeasurement,
} from "../deploy/ack/preview-initial-measurement.ts";
import {
	p3Application,
	p3Deadline,
} from "../deploy/ack/preview-p3-sequence.ts";
import { measurePreviewTemplatePreflight } from "../deploy/ack/preview-template-preflight.ts";
import { templatePreflightExpectedReply } from "../deploy/ack/production-template-measurement.ts";
import { publishSingleAgentTemplateValidation } from "../deploy/ack/runtime-inputs.ts";
import * as preflight from "../deploy/ack/template-model-preflight.mjs";
import {
	productionTemplatePreflightFailureCodes,
	readPreviewPreflightFailure,
} from "../deploy/ack/template-preflight-failure-codes.mjs";
import { templatePreflightValidationReceipt } from "../deploy/ack/template-validation.mjs";
import {
	fixedP3App,
	initialPreviewInputs,
	initialTarget,
	p3AppSource,
	p3Run,
	validationContext,
} from "./support/p3-model-egress.mjs";

const {
	projectPodStartupReceipt,
	preflightLocalPort,
	runTemplateRunnerWithPortForwardRecovery,
	validateTemplatePreflightJob,
	renderTemplatePreflightPod,
	observeTemplatePreflightLayout,
} = preflight;

const script = new URL(
	"../deploy/ack/template-model-preflight.mjs",
	import.meta.url,
).pathname;
const repositoryRoot = new URL("..", import.meta.url).pathname;
const p3NamespaceReadbackFor = (target) => `
if(args.includes("get") && args.includes("namespace")){
 const target=${JSON.stringify(target)};
 const name=args[args.indexOf("namespace")+1];
 console.log(JSON.stringify({metadata:{name,uid:name==="kube-system"?target.clusterUid:target.namespaceUid,
  labels:{"agent-infra.agora.io/bootstrap-id":target.installationId}}}));process.exit(0);
}`;

const p3NamespaceReadback = p3NamespaceReadbackFor(validationContext);

test("the protected recovery preflight reports malformed private input at its real CLI boundary", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "template-recovery-diagnostics-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const job = join(dir, "private-path-marker.json");
	await writeFile(job, "synthetic private job payload", { mode: 0o600 });
	const repository = "AgoraIO-Extensions/agent-infra";
	const result = spawnSync(
		process.execPath,
		[script, job, "--codex-recovery-candidate"],
		{
			encoding: "utf8",
			timeout: 10_000,
			env: {
				GITHUB_REPOSITORY: repository,
				GITHUB_EVENT_NAME: "workflow_dispatch",
				GITHUB_REF: "refs/heads/main",
				GITHUB_REF_PROTECTED: "true",
				GITHUB_SHA: "a".repeat(40),
				GITHUB_WORKFLOW_REF:
					repository +
					"/.github/workflows/maintain-ack-4405.yml@refs/heads/main",
				ACK_4405_COMMAND: "qualify-codex-recovery",
				ACK_4405_ACTIVE_CODEX_IMAGE: "synthetic-private-image",
			},
		},
	);
	assert.ifError(result.error);
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.equal(
		result.stderr,
		"ACK_4405_QUALIFICATION_FAILED stage=input-preparation code=SYNTAX_ERROR\n",
	);
});

test("the production template preflight reports job input syntax failures safely", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "template-preflight-diagnostics-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const job = join(dir, "job.json");
	await writeFile(job, "synthetic private job payload", { mode: 0o600 });
	const result = spawnSync(
		process.execPath,
		[script, "--production-job", job],
		{
			encoding: "utf8",
			timeout: 10_000,
		},
	);
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.equal(
		result.stderr,
		"ACK_TEMPLATE_PREFLIGHT_JOB_INPUT_SYNTAX_ERROR\n",
	);
});

test("the production template preflight preserves fixed codes and falls back for unknown errors", () => {
	const cases = [
		[["--production-job"], "JOB_REQUIRED"],
		[["--production-job", "relative-fixture.json"], "JOB_PATH_INVALID"],
		[
			["--production-job", join(tmpdir(), "A".repeat(4096))],
			"ACK_TEMPLATE_PREFLIGHT_FAILED",
		],
		[[join(tmpdir(), "A".repeat(4096))], "ACK_TEMPLATE_PREFLIGHT_FAILED"],
	];
	for (const [args, code] of cases) {
		const result = spawnSync(process.execPath, [script, ...args], {
			encoding: "utf8",
			timeout: 10_000,
		});
		assert.equal(result.status, 1);
		assert.equal(result.stdout, "");
		assert.equal(result.stderr, `${code}\n`);
	}
});

test("the production preflight falls back for an unknown uppercase error message", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "template-preflight-diagnostics-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const fixture = join(dir, "synthetic-error.mjs");
	const job = join(dir, "job.json");
	await writeFile(
		fixture,
		`
		import fs from "node:fs/promises";
		import { syncBuiltinESMExports } from "node:module";
		const lstat = fs.lstat;
		fs.lstat = (path, ...options) => {
			if (path === ${JSON.stringify(job)}) throw new Error("PREFLIGHT_SYNTHETIC_PRIVATE_MARKER");
			return lstat(path, ...options);
		};
		syncBuiltinESMExports();
	`,
	);
	const result = spawnSync(
		process.execPath,
		["--import", fixture, script, "--production-job", job],
		{
			encoding: "utf8",
			timeout: 10_000,
		},
	);
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.equal(result.stderr, "ACK_TEMPLATE_PREFLIGHT_FAILED\n");
});

test("the production preflight names aborts by stage and keeps a fixed abort reason", async () => {
	const { setTimeout: delay } = await import("node:timers/promises");
	const abortWith = async (reason) => {
		const controller = new AbortController();
		const pending = delay(60_000, undefined, { signal: controller.signal });
		controller.abort(reason);
		return pending.then(
			() => assert.fail("the delay must abort"),
			(error) => error,
		);
	};
	// node:timers/promises rejects with Node's AbortError, not a DOMException.
	const nodeAbort = await abortWith();
	assert.equal(nodeAbort instanceof DOMException, false);
	assert.equal(
		preflight.templatePreflightFailureCode(nodeAbort, "actual-runtime-events"),
		"ACK_TEMPLATE_PREFLIGHT_ACTUAL_RUNTIME_EVENTS_ABORTED",
	);
	assert.equal(
		preflight.templatePreflightFailureCode(nodeAbort, "terminal-wait"),
		"ACK_TEMPLATE_PREFLIGHT_TERMINAL_WAIT_ABORTED",
	);
	const renewalTimeout = new Error("TEMPLATE_EXECUTION_RENEWAL_TIMEOUT");
	for (const [error, stage, code] of [
		// The renewal rejects with its timeout reason, or a waiting delay rejects with it as the abort cause.
		[
			renewalTimeout,
			"actual-runtime-events",
			"ACK_TEMPLATE_PREFLIGHT_ACTUAL_RUNTIME_EVENTS_RENEWAL_TIMEOUT",
		],
		[
			await abortWith(renewalTimeout),
			"terminal-wait",
			"ACK_TEMPLATE_PREFLIGHT_TERMINAL_WAIT_RENEWAL_TIMEOUT",
		],
		[renewalTimeout, "unlisted-stage", "TEMPLATE_EXECUTION_RENEWAL_TIMEOUT"],
		[
			await abortWith(new Error("TEMPLATE_REAL_MODEL_TERMINAL_UNCONFIRMED")),
			"terminal-wait",
			"TEMPLATE_REAL_MODEL_TERMINAL_UNCONFIRMED",
		],
	])
		assert.equal(preflight.templatePreflightFailureCode(error, stage), code);
	assert.equal(
		preflight.templatePreflightFailureCode(
			await abortWith(new Error("PREFLIGHT_SYNTHETIC_PRIVATE_MARKER")),
			"terminal-wait",
		),
		"ACK_TEMPLATE_PREFLIGHT_TERMINAL_WAIT_ABORTED",
	);
	for (const code of [
		"TEMPLATE_REAL_MODEL_DEPENDENCY_UNAVAILABLE",
		"TEMPLATE_REAL_MODEL_TERMINAL_UNCONFIRMED",
		"TEMPLATE_REAL_MODEL_TURN_OVER_WINDOW",
	])
		assert.equal(
			preflight.templatePreflightFailureCode(new Error(code), "terminal-wait"),
			code,
		);
});

test("template model config binds the relay credential into the V4 option", async () => {
	const source = await readFile(script, "utf8");
	assert.match(
		source,
		/--from-file=model-credential=\$\{modelCredentialFile\}/u,
	);
	assert.match(source, /modelCredentialFile/);
	assert.match(source, /writeFile\(modelCredentialFile, modelCredential/u);
});

const baseJob = {
	schemaVersion: 1,
	scope: "isolated-template-real-model",
	kubeconfig: "/private/kubeconfig",
	namespace: "test-ack",
	sourceCommit: "a".repeat(40),
	templateId: "claude",
	driver: "claude",
	protocol: "anthropic-messages-v1",
	operatorApprovalRef: "approved-fixture",
	worktree: "/private/source",
	outputDirectory: "/private/output",
	imageReference: `registry.example.test/runtime@sha256:${"b".repeat(64)}`,
	imageDigest: `sha256:${"b".repeat(64)}`,
	modelId: "test-model",
	modelOptionId: "test:model",
	reasoningLevel: "high",
	configurationRevision: "rev-1",
	runtimeConfigVersion: "v1",
	approvedRelayOrigin: "https://relay.example.test",
	grantPrivateKeyFile: "/private/grant",
	runtimeServiceTokenFile: "/private/token",
	relayKeyFile: "/private/key",
	expectedResourceLimits: { cpu: "1", memory: "2Gi" },
	placement: { nodeSelector: { type: "virtual-kubelet" } },
};

test("template preflight waits for RuntimeHost startup before readiness", () => {
	const { pod } = renderTemplatePreflightPod({
		job: baseJob,
		owner: "claude-healthz-test",
		publicKey: "public",
		modelConfig: "{}",
		serviceToken: "synthetic",
	});
	assert.deepEqual(pod.spec.containers[0].startupProbe, {
		httpGet: { path: "/healthz", port: 3003 },
		failureThreshold: 181,
		periodSeconds: 5,
	});
	assert.deepEqual(pod.spec.containers[0].readinessProbe, {
		httpGet: { path: "/healthz", port: 3003 },
		initialDelaySeconds: 2,
		periodSeconds: 3,
	});
	const shortWindow = renderTemplatePreflightPod({
		job: { ...baseJob, podReadyTimeoutSeconds: 60 },
		owner: "claude-healthz-short",
		publicKey: "public",
		modelConfig: "{}",
		serviceToken: "synthetic",
	});
	assert.equal(
		shortWindow.pod.spec.containers[0].startupProbe.failureThreshold,
		13,
	);
});

test("template runner retries once after a dead forward before submit intent", async () => {
	const calls = [];
	const forward = spawn(process.execPath, [
		"-e",
		"setTimeout(() => process.exit(1), 10)",
	]);
	const forwardState = { failed: false };
	forward.once("error", () => {
		forwardState.failed = true;
	});
	forward.once("exit", () => {
		forwardState.failed = true;
	});
	await new Promise((resolve) => forward.once("exit", resolve));
	let runnerStarts = 0;
	await runTemplateRunnerWithPortForwardRecovery({
		run: async () => {
			runnerStarts++;
			calls.push("run");
			return runnerStarts === 1 ? 1 : 0;
		},
		canRetry: () => forwardState.failed,
		hasSubmitted: async () => false,
	});
	assert.deepEqual(calls, ["run", "run"]);
	assert.equal(runnerStarts, 2);
});

test("template runner never retries after a live forward or submitted intent", async () => {
	for (const [canRetry, hasSubmitted] of [
		[false, false],
		[true, true],
	]) {
		let runs = 0;
		await assert.rejects(
			runTemplateRunnerWithPortForwardRecovery({
				run: async () => {
					runs++;
					return 1;
				},
				canRetry: () => canRetry,
				hasSubmitted: async () => hasSubmitted,
			}),
			/TEMPLATE_PREFLIGHT_FAILED/u,
		);
		assert.equal(runs, 1);
	}
});

test("template runner stops when submit intent cannot be inspected", async () => {
	let runs = 0;
	await assert.rejects(
		runTemplateRunnerWithPortForwardRecovery({
			run: async () => {
				runs++;
				return 1;
			},
			canRetry: () => true,
			hasSubmitted: async () => {
				throw Object.assign(new Error("permission denied"), { code: "EACCES" });
			},
		}),
	);
	assert.equal(runs, 1);
});

test("native single-Agent publisher checks a pinned mirror against its deployment's release", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "single-agent-mirror-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const name = "agent-runtime-opencode";
	const sourceCommit = "578846f31a265772a510563c85f51e983a3b2c5a";
	const imageDigest =
		"sha256:bef0ed2406c79d8a019954a954f437893048c1edf79d7c7cbe6ad5bf05a4ffa1";
	const context = {
		sourceCommit,
		clusterUid: "cluster-test",
		namespace: baseJob.namespace,
		namespaceUid: "namespace-test",
		installationId: "installation-test",
	};
	const template = {
		templateId: "opencode",
		driver: "acp",
		imageDigest,
		modelId: baseJob.modelId,
		configurationRevision: baseJob.configurationRevision,
	};
	const repositoryPrefix = "registry.example.test/server/eep/agent-infra";
	const image = { name, digest: imageDigest, status: "copied" };
	const receipt = {
		schemaVersion: 1,
		status: "passed",
		sourceSha: sourceCommit,
		images: [
			{
				name: "agent-runtime-pi",
				digest: `sha256:${"c".repeat(64)}`,
				status: "present",
			},
			image,
		],
	};
	const jobFile = join(dir, "job.json");
	const run = async (
		prefix,
		mirror,
		expectedError,
		namespace = baseJob.namespace,
	) => {
		const target = { ...context, namespace };
		const job = {
			...baseJob,
			...template,
			protocol: "openai-responses-v1",
			sourceCommit,
			namespace,
			validationContext: target,
			imageReference: `${prefix}/${name}@${imageDigest}`,
		};
		const bytes = JSON.stringify(job);
		await writeFile(jobFile, bytes, { mode: 0o600 });
		const binding = {
			revision: "deployment-1",
			releaseId: "release-1",
			agentId: "agent-1",
			expectedConfigurationRevision: 3,
			jobFile,
			jobFileSha256: createHash("sha256").update(bytes).digest("hex"),
			expected: {
				...template,
				context: target,
				kubeconfig: job.kubeconfig,
				mirror,
			},
		};
		// The relative attempt directory stops an admitted job before Kubernetes I/O.
		await assert.rejects(
			publishSingleAgentTemplateValidation(
				{
					readBinding: async () => binding,
					readPublication: async () => ({ status: "absent" }),
				},
				"relative",
			),
			expectedError,
		);
	};
	const admitted = /PREFLIGHT_OUTPUT_NOT_PRIVATE/;
	const refused = /PREFLIGHT_JOB_BINDING_INVALID/;
	await run("ghcr.io/agoraio-extensions/agent-infra", undefined, admitted);
	await run(repositoryPrefix, { repositoryPrefix, receipt }, admitted);
	const previewPrefix = repositoryPrefix + "/preview/p1";
	const previewReceipt = { ...receipt, schemaVersion: 2, previewSlot: "p1" };
	const p1 = "agent-infra-preview-p1";
	const previewMirror = { repositoryPrefix, receipt: previewReceipt };
	await run(previewPrefix, previewMirror, admitted, p1);
	await run("undefined/preview/p1", { receipt: previewReceipt }, refused, p1);
	await run(previewPrefix, previewMirror, refused, "agent-infra-preview-p2");
	await run(previewPrefix, previewMirror, refused);
	await run(repositoryPrefix, previewMirror, refused, p1);
	await run(repositoryPrefix + "/preview/p2", previewMirror, refused, p1);
	await run(
		repositoryPrefix + "/preview/p2",
		{ repositoryPrefix, receipt: { ...previewReceipt, previewSlot: "p2" } },
		refused,
		"agent-infra-preview-p2",
	);
	await run("other.example.test/preview/p1", previewMirror, refused, p1);
	await run(previewPrefix, { repositoryPrefix, receipt }, refused, p1);
	await run(repositoryPrefix, undefined, refused);
	await run("other.example.test", { repositoryPrefix, receipt }, refused);
	for (const change of [
		{ schemaVersion: 3 },
		{ previewSlot: undefined },
		{ previewSlot: "p2" },
		{ schemaVersion: 1 },
	]) {
		await run(
			previewPrefix,
			{ repositoryPrefix, receipt: { ...previewReceipt, ...change } },
			refused,
			p1,
		);
	}
	for (const [namespace, prefix, source] of [
		[baseJob.namespace, repositoryPrefix, receipt],
		[p1, previewPrefix, previewReceipt],
	]) {
		for (const change of [
			{ status: "failed" },
			{ sourceSha: "f".repeat(40) },
			{ images: [image, image] },
			{ images: [{ ...image, name: "agent-runtime-pi" }] },
			{ images: [{ ...image, digest: `sha256:${"f".repeat(64)}` }] },
			{ images: [{ ...image, status: "failed" }] },
		]) {
			await run(
				prefix,
				{ repositoryPrefix, receipt: { ...source, ...change } },
				refused,
				namespace,
			);
		}
		await run(
			prefix,
			{
				repositoryPrefix,
				receipt: { ...source, images: [{ ...image, status: "present" }] },
			},
			admitted,
			namespace,
		);
	}
});

test("single-Agent capture rejects a job outside its deployment tuple before starting an attempt", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "single-agent-preflight-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const context = {
		sourceCommit: baseJob.sourceCommit,
		clusterUid: "cluster-1",
		installationId: "install-1",
		namespace: baseJob.namespace,
		namespaceUid: "namespace-1",
	};
	const job = {
		...baseJob,
		imageReference: `ghcr.io/agoraio-extensions/agent-infra/agent-runtime-claude@${baseJob.imageDigest}`,
		validationContext: context,
	};
	const expected = {
		context,
		kubeconfig: job.kubeconfig,
		templateId: job.templateId,
		driver: job.driver,
		modelId: job.modelId,
		imageDigest: job.imageDigest,
		configurationRevision: job.configurationRevision,
	};
	const file = join(dir, "job.json");
	const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
	const foreign = JSON.stringify({ ...job, validationContext: undefined });
	await writeFile(file, `${foreign}\n`, { mode: 0o600 });
	for (const expectedJobSha256 of [undefined, digest(foreign)]) {
		await assert.rejects(
			preflight.runSingleAgentTemplatePreflight(
				file,
				expected,
				dir,
				expectedJobSha256,
			),
			/PREFLIGHT_JOB_HASH_INVALID/,
		);
	}
	for (const change of [
		{ imageReference: baseJob.imageReference },
		{ imageDigest: `sha256:${"d".repeat(64)}` },
		{ sourceCommit: "c".repeat(40) },
		{ kubeconfig: "/private/foreign" },
		{ namespace: "foreign" },
		{ templateId: "pi" },
		{ driver: "pi" },
		{ modelId: "foreign-model" },
		{ configurationRevision: "other-revision" },
		{ transport: "paseo-sdk-pod" },
		{ validationContext: { ...context, installationId: "foreign" } },
		{ validationContext: undefined },
	]) {
		const bytes = JSON.stringify({ ...job, ...change });
		await writeFile(file, bytes, {
			mode: 0o600,
		});
		await assert.rejects(
			preflight.runSingleAgentTemplatePreflight(
				file,
				expected,
				dir,
				digest(bytes),
			),
		);
	}
	assert.deepEqual(await readdir(dir), ["job.json"]);
	// Only this subprocess sees the simulated Kubernetes read. A foreign namespace UID
	// must reject both attempts even when the job requests a directory with old evidence.
	const stale = join(dir, "stale");
	await mkdir(stale);
	await writeFile(join(stale, "template-model-validation.receipt.json"), "{}");
	const attemptJob = JSON.stringify({
		...job,
		outputDirectory: stale,
		protocol: "openai-responses-v1",
	});
	await writeFile(file, attemptJob);
	await writeFile(join(dir, "expected.json"), JSON.stringify(expected));
	await writeFile(
		join(dir, "kubectl"),
		`#!${process.execPath}
const args = process.argv.slice(2);
if (args[4] !== "get" || args[5] !== "namespace") process.exit(27);
console.log(JSON.stringify({metadata:{uid:"other-cluster"}}));`,
		{ mode: 0o700 },
	);
	const result = spawnSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
		import assert from "node:assert/strict";
		import { readFile } from "node:fs/promises";
		import { runSingleAgentTemplatePreflight } from ${JSON.stringify(new URL("../deploy/ack/template-model-preflight.mjs", import.meta.url).href)};
		const [file, expected, root, hash] = process.argv.slice(1);
		for (let i = 0; i < 2; i++)
			await assert.rejects(runSingleAgentTemplatePreflight(file, JSON.parse(await readFile(expected)), root, hash), /PREFLIGHT_TARGET_INVALID/);
	`,
			file,
			join(dir, "expected.json"),
			dir,
			digest(attemptJob),
		],
		{
			encoding: "utf8",
			env: { ...process.env, PATH: dir },
		},
	);
	assert.equal(result.status, 0, result.stderr);
	const outputs = (await readdir(dir)).filter((name) =>
		name.startsWith("template-run-"),
	);
	assert.equal(outputs.length, 2);
	for (const output of outputs) {
		assert.equal((await stat(join(dir, output))).mode & 0o777, 0o700);
		assert.deepEqual(await readdir(join(dir, output)), []);
	}
});

test("Codex Native preflight requires isolated resources before signing", () => {
	const job = {
		...baseJob,
		templateId: "codex",
		driver: "codex",
		protocol: "openai-responses-v1",
	};
	const render = (input) =>
		renderTemplatePreflightPod({
			job: input,
			owner: "codex-native-test",
			publicKey: "public",
			modelConfig: "{}",
			serviceToken: "synthetic",
		});
	assert.throws(() => render(job), /CODEX_NATIVE_RESOURCE_PROFILE_REQUIRED/);
	const { pod, serviceAccount, networkPolicy, pvc } = render({
		...job,
		resourceProfileRef: "native-fixture",
		storageClassName: "disk",
		storageSize: "20Gi",
		modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
		dnsEgress: [{ ip: "192.0.2.2" }],
	});
	assert.equal(pod.spec.serviceAccountName, serviceAccount.metadata.name);
	assert.equal(pod.spec.automountServiceAccountToken, false);
	assert.equal(pod.spec.shareProcessNamespace, false);
	assert.deepEqual(
		pod.spec.volumes.find(({ name }) => name === "tmp"),
		{
			name: "tmp",
			emptyDir: { medium: "Memory", sizeLimit: "128Mi" },
		},
	);
	assert.deepEqual(
		networkPolicy.spec.podSelector.matchLabels,
		pod.metadata.labels,
	);
	assert.equal(
		pod.spec.volumes[0].persistentVolumeClaim.claimName,
		pvc.metadata.name,
	);
	assert.equal(
		pod.spec.containers[0].env.find(
			({ name }) => name === "AGENT_INFRA_RUNTIME_ISOLATION_MODE",
		).value,
		"container-boundary",
	);
});

test("Codex SDK preflight uses Responses and its private Codex companion", () => {
	const job = {
		...baseJob,
		templateId: "codex",
		driver: "codex",
		protocol: "openai-responses-v1",
		transport: "paseo-sdk-pod",
		resourceProfileRef: "codex-sdk-test",
		storageClassName: "disk",
		storageSize: "20Gi",
		modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
		dnsEgress: [{ ip: "192.0.2.2" }],
	};
	assert.equal(validateTemplatePreflightJob(job).driver, "codex");
	const { pod, binding } = renderTemplatePreflightPod({
		job,
		owner: "codex-sdk-test",
		publicKey: "public",
		modelConfig: "{}",
		serviceToken: "synthetic-service-token",
	});
	assert.equal(binding, undefined);
	assert.equal(pod.spec.containers.length, 2);
	assert.equal(pod.spec.containers[1].name, "pi-paseo");
	assert.deepEqual(pod.spec.containers[1].env, [
		{ name: "AGENT_INFRA_PASEO_PROVIDER", value: "codex" },
	]);
	assert.equal(pod.spec.shareProcessNamespace, false);
	assert.deepEqual(
		pod.spec.containers[0].env.filter(
			(entry) => entry.name === "AGENT_INFRA_RUNTIME_TRANSPORT",
		),
		[{ name: "AGENT_INFRA_RUNTIME_TRANSPORT", value: "paseo-sdk-pod" }],
	);
	for (const invalid of [
		{ ...job, driver: "pi" },
		{ ...job, protocol: "anthropic-messages-v1" },
		{ ...job, transport: "paseo-sdk" },
	])
		assert.throws(() => validateTemplatePreflightJob(invalid));
});

test("Claude SDK Pod preflight uses Messages and its private Claude companion", () => {
	const job = {
		...baseJob,
		transport: "paseo-sdk-pod",
		resourceProfileRef: "claude-sdk-test",
		storageClassName: "disk",
		storageSize: "20Gi",
		modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
		dnsEgress: [{ ip: "192.0.2.2" }],
	};
	const { pod } = renderTemplatePreflightPod({
		job: validateTemplatePreflightJob(job),
		owner: "claude-sdk-test",
		publicKey: "public",
		modelConfig: "{}",
		serviceToken: "synthetic",
	});
	assert.equal(pod.spec.containers.length, 2);
	assert.equal(pod.spec.containers[1].name, "claude-paseo");
	assert.deepEqual(pod.spec.containers[1].env, [
		{ name: "AGENT_INFRA_PASEO_PROVIDER", value: "claude" },
	]);
	assert.equal(pod.spec.shareProcessNamespace, false);
	assert.deepEqual(
		pod.spec.containers[0].env.filter(
			(entry) => entry.name === "AGENT_INFRA_RUNTIME_TRANSPORT",
		),
		[{ name: "AGENT_INFRA_RUNTIME_TRANSPORT", value: "paseo-sdk-pod" }],
	);
	for (const invalid of [
		{ ...job, driver: "pi" },
		{ ...job, protocol: "openai-responses-v1" },
		{ ...job, transport: "paseo-sdk" },
	])
		assert.throws(() => validateTemplatePreflightJob(invalid));
});

test("OpenCode preflight renders the CPU split selected for that SDK image", () => {
	const job = {
		...baseJob,
		templateId: "opencode",
		driver: "acp",
		transport: "paseo-sdk-pod",
		companionCpuLimitPercent: 80,
		resourceProfileRef: "opencode-sdk-test",
		storageClassName: "disk",
		storageSize: "20Gi",
		modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
		dnsEgress: [{ ip: "192.0.2.2" }],
	};
	const { pod } = renderTemplatePreflightPod({
		job: validateTemplatePreflightJob(job),
		owner: "opencode-sdk-test",
		publicKey: "public",
		modelConfig: "{}",
		serviceToken: "synthetic",
	});
	assert.deepEqual(
		pod.spec.containers.map((c) => [c.name, c.resources.limits.cpu]),
		[
			["runtime", "200m"],
			["opencode-paseo", "800m"],
		],
	);
	for (const change of [
		{ transport: undefined },
		{ templateId: "pi", driver: "pi" },
		{ companionCpuLimitPercent: 50 },
	]) {
		assert.throws(
			() => validateTemplatePreflightJob({ ...job, ...change }),
			/PREFLIGHT_TRANSPORT_INVALID/u,
		);
	}
});

test("Pi SDK preflight selects the same transport as its session Pod and keeps the model key execution scoped", () => {
	const job = {
		...baseJob,
		resourceProfileRef: "pi-test",
		storageClassName: "disk",
		storageSize: "1Gi",
		modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
		dnsEgress: [{ ip: "192.0.2.2" }],
		templateId: "pi",
		driver: "pi",
		transport: "paseo-sdk-pod",
	};
	const { pod } = renderTemplatePreflightPod({
		job,
		owner: "pi-test",
		publicKey: "public",
		modelConfig: "{}",
		serviceToken: "test",
	});
	assert.deepEqual(
		pod.spec.containers[0].env.filter(
			(e) => e.name === "AGENT_INFRA_RUNTIME_TRANSPORT",
		),
		[{ name: "AGENT_INFRA_RUNTIME_TRANSPORT", value: "paseo-sdk-pod" }],
	);
	assert.equal(
		pod.metadata.annotations["k8s.aliyun.com/eci-auto-imc"],
		"false",
	);
	assert.throws(() =>
		validateTemplatePreflightJob({ ...job, driver: "claude" }),
	);
	assert.throws(() =>
		validateTemplatePreflightJob({ ...job, protocol: "openai-responses-v1" }),
	);
	assert.throws(
		() => validateTemplatePreflightJob({ ...job, transport: "paseo-sdk" }),
		/PREFLIGHT_TRANSPORT_INVALID/u,
	);
});

test("ECI template preflight pins a source-bound ImageCache and disables cold pulls", () => {
	const job = validateTemplatePreflightJob({
		...baseJob,
		templateId: "codex",
		driver: "codex",
		protocol: "openai-responses-v1",
		transport: "paseo-sdk-pod",
		imageReference: `ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@${baseJob.imageDigest}`,
		resourceProfileRef: "codex-sdk-test",
		storageSize: "20Gi",
		storageClassName: "disk",
		modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
		dnsEgress: [{ ip: "192.0.2.2" }],
		imageCacheId: "imc-test123",
	});
	const { pod } = renderTemplatePreflightPod({
		job,
		owner: "cache-test",
		publicKey: "public",
		modelConfig: "{}",
		serviceToken: "test",
	});
	assert.equal(
		pod.metadata.annotations["k8s.aliyun.com/eci-imc-id"],
		"imc-test123",
	);
	assert.equal(
		pod.metadata.annotations["k8s.aliyun.com/imc-perfect-match"],
		"true",
	);
	assert.equal(
		pod.metadata.annotations["k8s.aliyun.com/eci-auto-imc"],
		"false",
	);
	assert.deepEqual(
		[...(pod.spec.initContainers ?? []), ...pod.spec.containers].map(
			(container) => container.imagePullPolicy,
		),
		["Never", "Never"],
	);
});

test("template preflight cache selection is source and image bound", () => {
	const imageReference = baseJob.imageReference;
	const receipt = {
		schemaVersion: 1,
		kind: "ack-image-cache",
		status: "ready",
		sourceSha: baseJob.sourceCommit,
		platform: "linux/amd64",
		caches: [{ id: "imc-test123", images: [imageReference] }],
	};
	assert.equal(
		cacheIdForTemplatePreflight(receipt, baseJob.sourceCommit, imageReference),
		"imc-test123",
	);
	assert.throws(
		() => cacheIdForTemplatePreflight(receipt, "b".repeat(40), imageReference),
		/PREFLIGHT_CACHE_SOURCE_MISMATCH/u,
	);
	assert.throws(
		() =>
			cacheIdForTemplatePreflight(
				receipt,
				baseJob.sourceCommit,
				`registry.example.test/runtime@sha256:${"c".repeat(64)}`,
			),
		/PREFLIGHT_CACHE_NOT_READY/u,
	);
});

test("Codex SDK runner produces receipts from the original Codex Paseo journal after a V1 reply", () =>
	verifySdkRunner("codex"));
test("Pi SDK runner signs its attested conversation and reads the original Pi journal", () =>
	verifySdkRunner("pi"));

async function verifySdkRunner(templateId) {
	const isCodex = templateId === "codex";
	const journalDirectory = isCodex ? "codex-paseo-driver" : "pi-driver";
	const directory = await realpath(
		await mkdtemp(join(tmpdir(), templateId + "-sdk-runner-")),
	);
	try {
		const save = async (name, value) => {
			const file = join(directory, name);
			await writeFile(file, value, { mode: 0o600 });
			return file;
		};
		const owner = "11111111-1111-4111-8111-111111111111";
		const preflightJob = {
			...baseJob,
			templateId,
			driver: templateId,
			protocol: isCodex ? "openai-responses-v1" : "anthropic-messages-v1",
			transport: "paseo-sdk-pod",
			resourceProfileRef: templateId + "-sdk-test",
			storageSize: "20Gi",
			storageClassName: "disk",
			modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
			dnsEgress: [{ ip: "192.0.2.2" }],
		};
		const job = {
			...preflightJob,
			worktree: process.cwd(),
			outputDirectory: join(directory, "output"),
			containerName: `ack-preflight-${templateId}-11111111`,
			agentId: `template-validation-agent-${templateId}-11111111`,
			runtimeBaseUrl: "http://127.0.0.1:3003/",
			runtimeModuleSha256: "c".repeat(64),
			grantIssuer: "ack-template-validation",
			workerId: "ack-template-validator",
			grantKeyId: "fixture",
			grantPrivateKeyFile: await save(
				"grant.pem",
				generateKeyPairSync("ed25519").privateKey.export({
					type: "pkcs8",
					format: "pem",
				}),
			),
			runtimeServiceTokenFile: await save(
				"service-token",
				"synthetic-service-token",
			),
			relayKeyFile: await save("relay-key", "synthetic-relay-key"),
		};
		const modelConfig = {
			schemaVersion: 4,
			configVersion: job.runtimeConfigVersion,
			defaultModelOptionId: job.modelOptionId,
			defaultReasoningLevel: job.reasoningLevel,
			modelOptions: [
				{
					modelOptionId: job.modelOptionId,
					protocol: job.protocol,
					authentication: isCodex ? "bearer" : "api-key",
					endpoint: isCodex
						? job.approvedRelayOrigin + "/v1"
						: job.approvedRelayOrigin,
					model: job.modelId,
					reasoningLevels: [job.reasoningLevel],
				},
			],
		};
		const { pod } = renderTemplatePreflightPod({
			job: preflightJob,
			owner,
			publicKey: "synthetic-public-key",
			modelConfig: JSON.stringify(modelConfig),
			serviceToken: "synthetic-service-token",
		});
		pod.metadata.uid = "33333333-3333-4333-8333-333333333333";
		pod.spec.nodeName = "virtual-kubelet-test";
		pod.status = {
			phase: "Running",
			containerStatuses: [
				{ name: "runtime", imageID: "containerd://" + job.imageDigest },
			],
		};
		const jobFile = await save("job.json", JSON.stringify(job));
		const fixtureFile = await save(
			"fixture.json",
			JSON.stringify({ job, pod, directory, journalDirectory }),
		);
		// Only this subprocess replaces kubectl/HTTP. The real proof CLI reads an actual protected journal.
		const preload = await save(
			"fixture.mjs",
			`
import childProcess from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import undici from ${JSON.stringify(new URL("../node_modules/undici/index.js", import.meta.url).pathname)};
const { job, pod, directory, journalDirectory } = JSON.parse(fs.readFileSync(process.env.ACK_SDK_RUNNER_FIXTURE, 'utf8'));
const originalExec = childProcess.execFileSync;
const originalNow = Date.now;
let elapsedDuringSubmit = 0;
let elapsedInTransit = 0;
const monotonicNow = performance.now.bind(performance);
Object.defineProperty(performance, 'now', { value: () => monotonicNow() + elapsedInTransit });
let renewed = false;
let originalLeaseExpiresAt;
let observedHostSecond;
let healthFailures = 0;
let healthSuccesses = 0;
let protectedReads = 0;
Date.now = () => originalNow() + elapsedDuringSubmit;
// The protected driver simulates time spent storing the acceptance after the response arrived.
globalThis.__advanceFixtureClock = ms => { elapsedDuringSubmit += ms; };
// Record the runner's 120 s success-window timers so a fixture can fire one while the acceptance is stored.
const scheduleTimer = globalThis.setTimeout;
const cancelTimer = globalThis.clearTimeout;
globalThis.__successWindowTimers = [];
// Long timers and request timeouts follow the fixture clock only when a fixture expires them.
const fixtureTimers = new Map();
globalThis.setTimeout = (callback, ms, ...args) => {
  if (ms === 120000) globalThis.__successWindowTimers.push(callback);
  const handle = scheduleTimer(callback, ms, ...args);
  if (ms >= 60000) fixtureTimers.set(handle, { deadline: Date.now() + ms, fire: () => callback(...args) });
  return handle;
};
globalThis.clearTimeout = handle => {
  fixtureTimers.delete(handle);
  cancelTimer(handle);
};
const timeoutSignal = AbortSignal.timeout.bind(AbortSignal);
const fixtureTimeouts = [];
AbortSignal.timeout = ms => {
  const controller = new AbortController();
  const real = timeoutSignal(ms);
  real.addEventListener('abort', () => controller.abort(real.reason), { once: true });
  fixtureTimeouts.push({ deadline: Date.now() + ms, controller });
  return controller.signal;
};
const expireFixtureTimers = () => {
  for (const [handle, timer] of fixtureTimers)
    if (timer.deadline <= Date.now()) {
      fixtureTimers.delete(handle);
      cancelTimer(handle);
      timer.fire();
    }
  for (const { deadline, controller } of fixtureTimeouts)
    if (deadline <= Date.now() && !controller.signal.aborted)
      controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
};
// The production submit crosses a real HTTP client. Undici's default 300 s header and body timeouts are scaled to 250 ms;
// Undici checks them on about 500 ms ticks, so the Runtime holds its headers and then its body for 2.5 s each, or never answers.
undici.setGlobalDispatcher(new undici.Agent({ headersTimeout: 250, bodyTimeout: 250 }));
const nativeFetch = globalThis.fetch;
const slowRuntime = http.createServer((request, response) => {
  const chunks = [];
  request.on('data', chunk => chunks.push(chunk));
  request.on('end', () => {
    if (request.url === '/silent') return;
    setTimeout(() => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.flushHeaders();
      setTimeout(() => response.end(Buffer.concat(chunks)), 2500);
    }, 2500);
  });
});
slowRuntime.on('connection', socket => socket.unref());
slowRuntime.listen(0, '127.0.0.1');
slowRuntime.unref();
await new Promise(resolve => slowRuntime.once('listening', resolve));
childProcess.execFileSync = (command, args, options) => {
  if (command !== 'kubectl') throw new Error('UNEXPECTED_COMMAND');
  if (args[4] === 'get') return JSON.stringify(pod);
  const scriptIndex = args.indexOf('-e');
  const script = args[scriptIndex + 1];
  if (script.includes('console.log(Date.now())')) {
    if (elapsedDuringSubmit) throw new Error('POD_EXEC_BUSY_AFTER_ACCEPT');
    return String(Date.now());
  }
  if (script.includes('createHash')) return job.runtimeModuleSha256;
  const proofArgs = args.slice(scriptIndex + 2);
  if (proofArgs.at(-1) === 'model-facts' && process.env.ACK_SDK_FIXTURE_OUTCOME === 'journal-readback')
    return 'synthetic malformed model facts';
  fs.appendFileSync(path.join(directory, 'proof-roots.jsonl'), JSON.stringify(proofArgs[0]) + '\\n');
  proofArgs[0] = path.join(directory, proofArgs[0].replace('/var/lib/agent-runtime/', ''));
  return originalExec(process.execPath, ['-e', script, ...proofArgs], options);
};
syncBuiltinESMExports();
globalThis.fetch = async (url, options) => {
  const route = new URL(url).pathname;
  if (route === '/healthz') {
    if (options.redirect !== 'error' || options.headers?.authorization || options.body) throw new Error('UNEXPECTED_HEALTH_REQUEST');
    const outcome = process.env.ACK_SDK_FIXTURE_OUTCOME;
    if (outcome === 'transient-health' && healthFailures++ === 0) throw new TypeError('fetch failed');
    if (outcome === 'transient-clock-budget' && healthFailures++ === 0) throw new TypeError('fetch failed');
    let hostNow = Date.now();
    if (['completed', 'transient-health'].includes(outcome) && observedHostSecond === undefined) hostNow -= 1000;
    if (outcome === 'transient-clock-budget' && healthSuccesses++ < 5) hostNow -= 1000;
    if (outcome === 'expired-clock') hostNow += 60000;
    if (outcome === 'delayed-clock') {
      hostNow += 2000;
      elapsedInTransit = 31000;
    }
    const date = new Date(hostNow).toUTCString();
    observedHostSecond = Date.parse(date);
    return new Response(null, { headers: { date } });
  }
  // The protected Runtime probe posts null to both V4 routes.
  if (options.body === 'null') return Response.json({ schemaVersion: 1, code: 'RUNTIME_REQUEST_INVALID' }, { status: 400 });
  const request = JSON.parse(options.body);
  if (route.endsWith('/authorizations/renew')) {
    renewed = true;
    return Response.json({ schemaVersion: 3, executionId: request.executionId, expiresAt: Date.now()+30000 });
  }
  if (route.endsWith('/turns')) {
    const r = request.businessRequest;
    const scope = pod.spec.containers[0].env.find(entry => entry.name === 'AGENT_INFRA_RUNTIME_SESSION_SCOPE');
    if (scope.value !== r.agentId + ':' + r.conversationId) return Response.json({ code: 'SESSION_SCOPE_MISMATCH' }, { status: 503 });
    const claims = JSON.parse(Buffer.from(r.grant.token.split('.')[1], 'base64url'));
    if (observedHostSecond < claims.issuedAt) throw new Error('GRANT_NOT_YET_VALID');
    if (['expired-clock', 'delayed-clock'].includes(process.env.ACK_SDK_FIXTURE_OUTCOME)) {
      fs.writeFileSync(path.join(directory, 'unexpected-clock-submit'), 'sent');
    }
    if (process.env.ACK_SDK_FIXTURE_OUTCOME === 'submit-error') {
      const intentPath = path.join(directory, 'submit-error-output', 'submit-intent.json');
      const observed = { requestId: r.requestId, executionId: r.executionId, intentPresent: fs.existsSync(intentPath) };
      fs.appendFileSync(path.join(directory, 'submitted.jsonl'), JSON.stringify(observed) + '\\n');
      return Response.json({ code: 'RUNTIME_DRIVER_INVALID' }, { status: 503 });
    }
    const ref = '22222222-2222-4222-8222-222222222222';
    const binding = { ref, agentId: r.agentId, conversationId: r.conversationId, sessionGeneration: r.sessionGeneration };
    const root = path.join(directory, journalDirectory);
    fs.mkdirSync(path.join(root, ref), { recursive: true });
    fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify({ sessions: [binding] }));
    const fact = { kind: 'model', phase: 'completed', operationRef: 'model-1', attemptRef: 'attempt-1',
      model: { configVersion: job.runtimeConfigVersion, modelOptionId: job.modelOptionId, modelId: job.modelId, reasoningLevel: job.reasoningLevel } };
    fs.writeFileSync(path.join(root, ref, 'state.json'), JSON.stringify({ binding, nativeId: 'paseo:' + ref,
      messages: ['PRIVATE-JOURNAL-SENTINEL'], turns: [{ executionId: r.executionId, turnId: r.turnId, status: 'completed', configVersion: job.runtimeConfigVersion, operationFacts: [fact] }] }));
    if (process.env.ACK_SDK_FIXTURE_OUTCOME === 'expired-failed') {
      originalLeaseExpiresAt = claims.expiresAt;
      elapsedDuringSubmit = 34360;
      fs.writeFileSync(path.join(root, ref, 'state.json'), JSON.stringify({binding, nativeId:'paseo:' + ref,
        turns:[{ executionId:r.executionId, turnId:r.turnId, status:'failed', configVersion:job.runtimeConfigVersion,
          nativeStopReason:'error', operationFacts:[], events:[
            {type:'error',executionId:'foreign',payload:{code:'RUNTIME_DEPENDENCY_UNAVAILABLE'}},
            {type:'error',executionId:r.executionId,payload:{code:'PRIVATE-JOURNAL-SENTINEL'}},
            {type:'error',executionId:r.executionId,payload:{code:'RUNTIME_EXECUTION_FAILED',message:'PRIVATE-JOURNAL-SENTINEL'}}] }] }));
      return Response.json({schemaVersion:4,hostSessionRef:'host-session',operationId:r.executionId,result:{outcome:'accepted',status:'failed'}});
    }
    if (['accepted-failed', 'accepted-failed-foreign'].includes(process.env.ACK_SDK_FIXTURE_OUTCOME)) {
      fs.appendFileSync(path.join(directory, 'terminal-submit-count'), '1');
      fs.writeFileSync(path.join(root, ref, 'state.json'), JSON.stringify({ binding, nativeId:'paseo:' + ref, messages:['PRIVATE-JOURNAL-SENTINEL'],
        turns:[{ executionId:r.executionId, turnId:r.turnId, status:'failed', configVersion:job.runtimeConfigVersion,
          operationFacts:[{...fact, phase:'failed', failureCode:'request_rejected'}] }] }));
      return Response.json({schemaVersion:4,hostSessionRef:'host-session',operationId:r.executionId,result:{outcome:'accepted',status:'failed'}});
    }
    const protectedOutcome = process.env.ACK_SDK_FIXTURE_OUTCOME;
    if (protectedOutcome.startsWith('protected-')) {
      const acceptedUnknown = ['protected-accepted-unknown', 'protected-accepted-unknown-late', 'protected-accepted-failed-slow-store'].includes(protectedOutcome);
      const status = { 'protected-accepted-failed-slow-store': 'failed', 'protected-accepted-completed-late-replay': 'completed',
        'protected-accepted-completed-over-window': 'completed', 'protected-accepted-completed-over-window-503': 'completed',
        'protected-timer-during-store': 'completed', 'protected-late-unknown': 'unknown', 'protected-journal-unknown': 'unknown', 'protected-accepted-unknown': 'unknown',
        'protected-accepted-unknown-late': 'unknown', 'protected-crossing-unknown': 'unknown',
        'protected-late-rejected': 'failed', 'protected-late-completed': 'completed', 'protected-unconfirmed': 'running',
        'protected-production-late-unknown': 'unknown', 'protected-production-submit-unconfirmed': 'running' }[protectedOutcome];
      // The accepted-unknown journal has an unknown model operation without any failure code.
      const facts = protectedOutcome === 'protected-accepted-failed-slow-store' ? []
        : acceptedUnknown ? [{ ...fact, phase: 'unknown' }]
        : protectedOutcome === 'protected-late-rejected' ? [{ ...fact, phase: 'failed', failureCode: 'request_rejected' }]
        : status === 'unknown' ? [{ ...fact, phase: 'unknown', failureCode: 'dependency_unavailable' }] : [fact];
      fs.writeFileSync(path.join(root, ref, 'state.json'), JSON.stringify({ binding, nativeId: 'paseo:' + ref, messages: ['PRIVATE-JOURNAL-SENTINEL'],
        turns: [{ executionId: r.executionId, turnId: r.turnId, status, configVersion: job.runtimeConfigVersion, operationFacts: facts }] }));
      const acceptedCompletedOverWindow = ['protected-accepted-completed-over-window', 'protected-accepted-completed-over-window-503'].includes(protectedOutcome);
      const accepted = protectedOutcome === 'protected-accepted-failed-slow-store' ? 'failed'
        : protectedOutcome === 'protected-accepted-completed-late-replay' || acceptedCompletedOverWindow ? 'completed'
        : acceptedUnknown || protectedOutcome === 'protected-production-late-unknown' ? 'unknown' : 'running';
      // The submit response reports completion at about 110 s; its replay arrives after the window.
      if (protectedOutcome === 'protected-accepted-completed-late-replay') elapsedDuringSubmit += 109000;
      // The submit response reports completion after the window; the replay never confirms it again.
      if (acceptedCompletedOverWindow) elapsedDuringSubmit += 121000;
      // A plain failure that arrives about a second before the window closes (the grant clock wait takes up to a second).
      if (protectedOutcome === 'protected-accepted-failed-slow-store') elapsedDuringSubmit += 118000;
      // The late submit response arrives after the success window.
      if (protectedOutcome === 'protected-accepted-unknown-late') elapsedDuringSubmit += 121000;
      // The production submit response reports the terminal 360 s after it was sent, past Undici's default timeouts;
      // a silent Runtime outlasts the terminal deadline after those timeouts would have fired.
      if (protectedOutcome.startsWith('protected-production-')) {
        const late = protectedOutcome === 'protected-production-late-unknown';
        const sent = nativeFetch(new URL(late ? '/late' : '/silent', 'http://127.0.0.1:' + slowRuntime.address().port), { ...options,
          body: JSON.stringify({ schemaVersion: 4, hostSessionRef: 'host-session', operationId: r.executionId, result: { outcome: 'accepted', status: accepted } }) });
        sent.catch(() => {});
        if (!late) await new Promise(resolve => setTimeout(resolve, 3000));
        elapsedDuringSubmit += late ? 360000 : 800000;
        expireFixtureTimers();
        return sent;
      }
      return Response.json({ schemaVersion: 4, hostSessionRef: 'host-session', operationId: r.executionId, result: { outcome: 'accepted', status: accepted } });
    }
    if (process.env.ACK_SDK_FIXTURE_OUTCOME === 'completed') elapsedDuringSubmit = 16000;
    return Response.json({ schemaVersion: 4, hostSessionRef: 'host-session', operationId: r.executionId, result: { outcome: 'accepted', status: 'completed' } });
  }
  if (route.endsWith('/events/read')) {
    if (process.env.ACK_SDK_FIXTURE_OUTCOME === 'expired-failed') {
      const event = JSON.parse(Buffer.from(request.grant.token.split('.')[1], 'base64url'));
      if (renewed || event.issuedAt < originalLeaseExpiresAt || event.expiresAt <= Date.now()) throw new Error('INVALID_LEASE_FIXTURE');
      return Response.json({schemaVersion:1,code:'RUNTIME_GRANT_INVALID',message:'PRIVATE-JOURNAL-SENTINEL'}, {status:403});
    }
    // After an over-window completed submit response, the replay stays empty (each read passes 330 s) or fails.
    if (process.env.ACK_SDK_FIXTURE_OUTCOME === 'protected-accepted-completed-over-window') {
      elapsedDuringSubmit += 330000;
      return Response.json({ schemaVersion: 4, hostSessionRef: request.hostSessionRef, executionId: request.executionId, events: [] });
    }
    if (process.env.ACK_SDK_FIXTURE_OUTCOME === 'protected-accepted-completed-over-window-503')
      return Response.json({ code: 'RUNTIME_UNAVAILABLE' }, { status: 503 });
    if (elapsedDuringSubmit && !renewed) throw new Error('RENEWAL_MISSING');
    const base = { schemaVersion: 1, executionId: request.executionId, occurredAt: new Date().toISOString() };
    const protectedOutcome = process.env.ACK_SDK_FIXTURE_OUTCOME;
    if (protectedOutcome.startsWith('protected-')) {
      // The first read passes the success window (or the whole terminal wait); later reads replay the terminal.
      const acceptedUnknown = ['protected-accepted-unknown', 'protected-accepted-unknown-late', 'protected-accepted-failed-slow-store'].includes(protectedOutcome);
      if (!acceptedUnknown && ++protectedReads === 1) {
        elapsedDuringSubmit += protectedOutcome === 'protected-unconfirmed' ? 800000 : 130000;
        // A read that starts inside the window and returns the terminal after it.
        if (protectedOutcome !== 'protected-crossing-unknown')
          return Response.json({ schemaVersion: 4, hostSessionRef: request.hostSessionRef, executionId: request.executionId, events: [] });
      }
      const model = { configVersion: job.runtimeConfigVersion, modelOptionId: job.modelOptionId, modelId: job.modelId, reasoningLevel: job.reasoningLevel };
      const unknown = { ...base, adapterEventKey: 'status-1', cursor: 'cursor-2', type: 'status', payload: { status: 'unknown' } };
      // An SDK event stream carries only the status; its model failure stays in the protected journal.
      const events = acceptedUnknown || ['protected-journal-unknown', 'protected-crossing-unknown'].includes(protectedOutcome) ? [unknown]
        : protectedOutcome === 'protected-late-rejected'
        ? [{ ...base, schemaVersion: 2, adapterEventKey: 'operation-1', cursor: 'cursor-1', type: 'operation',
            payload: { kind: 'model', phase: 'failed', operationRef: 'model-1', attemptRef: 'attempt-1', failureCode: 'request_rejected', durationMs: 37, model } },
          { ...base, adapterEventKey: 'completed-1', cursor: 'cursor-2', type: 'completed', payload: { status: 'failed' } }]
        : protectedOutcome === 'protected-late-unknown'
        ? [{ ...base, schemaVersion: 2, adapterEventKey: 'operation-1', cursor: 'cursor-1', type: 'operation',
            payload: { kind: 'model', phase: 'unknown', operationRef: 'model-1', attemptRef: 'attempt-1', failureCode: 'dependency_unavailable', durationMs: 110000, model } },
          unknown]
        : [{ ...base, adapterEventKey: 'text-1', cursor: 'cursor-1', type: 'text', payload: { delta: 'READY' } },
          { ...base, adapterEventKey: 'completed-1', cursor: 'cursor-2', type: 'completed', payload: { status: 'completed' } }];
      return Response.json({ schemaVersion: 4, hostSessionRef: request.hostSessionRef, executionId: request.executionId, events });
    }
    if (['accepted-failed', 'accepted-failed-foreign'].includes(process.env.ACK_SDK_FIXTURE_OUTCOME)) {
      fs.appendFileSync(path.join(directory,'terminal-read-count'),'1');
      const foreign = process.env.ACK_SDK_FIXTURE_OUTCOME === 'accepted-failed-foreign'
        ? [{...base,executionId:'foreign-execution',adapterEventKey:'foreign',cursor:'foreign',type:'operation',payload:{kind:'model',phase:'failed',failureCode:'request_rejected',operationRef:'foreign',attemptRef:'foreign'}}]
        : [];
      return Response.json({schemaVersion:4,hostSessionRef:request.hostSessionRef,executionId:request.executionId,events:[
        ...foreign,
        {...base,adapterEventKey:'text',cursor:'c1',type:'text',payload:{delta:'PRIVATE-JOURNAL-SENTINEL'}},
        {...base,adapterEventKey:'error',cursor:'c2',type:'error',payload:{code:'RUNTIME_EXECUTION_FAILED',message:'Runtime execution failed',retryable:false}},
        {...base,adapterEventKey:'end',cursor:'c3',type:'completed',payload:{status:'failed'}}]});
    }
    if (!['completed', 'transient-health', 'transient-clock-budget', 'journal-readback'].includes(process.env.ACK_SDK_FIXTURE_OUTCOME)) {
      const payload = { kind: 'model', phase: 'unknown', operationRef: 'model-1', attemptRef: 'attempt-1',
        failureCode: 'response_incomplete', durationMs: 37,
        model: { configVersion: job.runtimeConfigVersion, modelOptionId: job.modelOptionId, modelId: job.modelId, reasoningLevel: job.reasoningLevel } };
      return Response.json({ schemaVersion: 4, hostSessionRef: 'host-session', executionId: request.executionId, events: [
        { ...base, adapterEventKey: 'text-1', cursor: 'cursor-1', type: 'text', payload: { delta: 'PRIVATE-JOURNAL-SENTINEL' } },
        process.env.ACK_SDK_FIXTURE_OUTCOME === 'unknown'
          ? { ...base, schemaVersion: 2, adapterEventKey: 'operation-1', cursor: 'cursor-2', type: 'operation', payload }
          : { ...base, adapterEventKey: 'completed-1', cursor: 'cursor-2', type: 'completed', payload: { status: 'failed' } },
      ] });
    }
    return Response.json({ schemaVersion: 4, hostSessionRef: request.hostSessionRef, executionId: request.executionId, events: [
      { ...base, adapterEventKey: 'text-1', cursor: 'cursor-1', type: 'text', payload: { delta: 'READY' } },
      { ...base, adapterEventKey: 'completed-1', cursor: 'cursor-2', type: 'completed', payload: { status: 'completed' } },
    ] });
  }
  throw new Error('UNEXPECTED_HTTP_ROUTE');
};
`,
		);
		const run = (file, outcome) =>
			spawnSync(
				process.execPath,
				[
					"--import",
					preload,
					new URL(
						"../deploy/ack/template-model-preflight-runner.mts",
						import.meta.url,
					).pathname,
					file,
				],
				{
					encoding: "utf8",
					timeout: 15_000,
					env: {
						...process.env,
						ACK_SDK_RUNNER_FIXTURE: fixtureFile,
						ACK_SDK_FIXTURE_OUTCOME: outcome,
					},
				},
			);
		const result = run(jobFile, "completed");
		assert.equal(result.status, 0, result.stdout + result.stderr);
		const transientOutput = join(directory, "transient-health-output");
		const transientJob = await save(
			"transient-health-job.json",
			JSON.stringify({ ...job, outputDirectory: transientOutput }),
		);
		const transient = run(transientJob, "transient-health");
		assert.equal(transient.status, 0, transient.stdout + transient.stderr);
		assert.equal(
			JSON.parse(
				await readFile(
					join(transientOutput, "template-model-preflight.receipt.json"),
				),
			).replyMatched,
			true,
		);
		const transientClockBudgetOutput = join(
			directory,
			"transient-clock-budget-output",
		);
		const transientClockBudgetJob = await save(
			"transient-clock-budget-job.json",
			JSON.stringify({ ...job, outputDirectory: transientClockBudgetOutput }),
		);
		const transientClockBudget = run(
			transientClockBudgetJob,
			"transient-clock-budget",
		);
		assert.equal(
			transientClockBudget.status,
			0,
			transientClockBudget.stdout + transientClockBudget.stderr,
		);
		for (const outcome of ["expired-clock", "delayed-clock"]) {
			const output = join(directory, outcome);
			const clockJob = await save(
				outcome + "-job.json",
				JSON.stringify({ ...job, outputDirectory: output }),
			);
			const rejected = run(clockJob, outcome);
			assert.equal(rejected.status, 1);
			assert.match(rejected.stderr, /actual-runtime-submit/);
			await assert.rejects(stat(join(output, "submit-intent.json")), {
				code: "ENOENT",
			});
		}
		await assert.rejects(stat(join(directory, "unexpected-clock-submit")), {
			code: "ENOENT",
		});
		const failedOutput = join(directory, "submit-error-output");
		const failedJob = await save(
			"submit-error-job.json",
			JSON.stringify({
				...job,
				outputDirectory: failedOutput,
			}),
		);
		const firstSubmit = run(failedJob, "submit-error");
		assert.equal(firstSubmit.status, 1);
		assert.match(firstSubmit.stderr, /RUNTIME_DRIVER_INVALID/);
		const attempted = JSON.parse(
			await readFile(join(directory, "submitted.jsonl"), "utf8"),
		);
		const intentPath = join(failedOutput, "submit-intent.json");
		const intentText = await readFile(intentPath, "utf8");
		const intent = JSON.parse(intentText);
		assert.equal(attempted.intentPresent, true);
		assert.equal((await stat(intentPath)).mode & 0o777, 0o600);
		assert.equal(intent.podUid, pod.metadata.uid);
		assert.equal(intent.frozen.requestId, attempted.requestId);
		assert.equal(intent.frozen.executionId, attempted.executionId);
		assert.equal(intent.sourceCommit, job.sourceCommit);
		assert.equal(intent.imageDigest, job.imageDigest);
		assert.doesNotMatch(
			intentText,
			/synthetic-relay-key|synthetic-service-token|BEGIN PRIVATE KEY|Reply with the single word/,
		);
		// A pre-fix attempt already submitted with an unrelated conversation.
		const previousIntent = JSON.stringify({
			...intent,
			frozen: {
				...intent.frozen,
				conversationId: "validation-conversation-before-fix",
			},
		});
		const previousOutput = join(directory, "previous-output");
		await mkdir(previousOutput, { mode: 0o700 });
		const previousPath = join(previousOutput, "submit-intent.json");
		await writeFile(previousPath, previousIntent, { mode: 0o600 });
		const previousJob = await save(
			"previous-job.json",
			JSON.stringify({ ...job, outputDirectory: previousOutput }),
		);
		const previous = run(previousJob, "submit-error");
		assert.equal(previous.status, 1);
		assert.match(previous.stderr, /original-runtime-submit-unconfirmed/);
		assert.equal(await readFile(previousPath, "utf8"), previousIntent);
		const repeated = run(failedJob, "submit-error");
		assert.equal(repeated.status, 1);
		assert.match(repeated.stderr, /original-runtime-submit-unconfirmed/);
		assert.deepEqual(
			JSON.parse(await readFile(join(directory, "submitted.jsonl"), "utf8")),
			attempted,
		);
		assert.equal(await readFile(intentPath, "utf8"), intentText);
		const receipt = JSON.parse(
			await readFile(
				join(job.outputDirectory, "template-model-preflight.receipt.json"),
				"utf8",
			),
		);
		assert.equal(receipt.modelOperationCount, 1);
		assert.equal(
			receipt.transportEvidence,
			isCodex ? "original-codex-driver-session" : "original-pi-driver-session",
		);
		assert.equal(receipt.terminalStatus, "completed");
		assert.deepEqual(
			(await readFile(join(directory, "proof-roots.jsonl"), "utf8"))
				.trim()
				.split("\n")
				.map(JSON.parse),
			[
				`/var/lib/agent-runtime/${journalDirectory}`,
				`/var/lib/agent-runtime/${journalDirectory}`,
				`/var/lib/agent-runtime/${journalDirectory}`,
				`/var/lib/agent-runtime/${journalDirectory}`,
				`/var/lib/agent-runtime/${journalDirectory}`,
				`/var/lib/agent-runtime/${journalDirectory}`,
			],
		);
		assert.equal(
			JSON.stringify(receipt).includes("PRIVATE-JOURNAL-SENTINEL"),
			false,
		);
		const terminalOutput = join(directory, "accepted-failed-output");
		const terminalJob = await save(
			"accepted-failed-job.json",
			JSON.stringify({ ...job, outputDirectory: terminalOutput }),
		);
		const earlyFailure = run(terminalJob, "accepted-failed");
		assert.equal(earlyFailure.status, 1);
		const diagnosticText = await readFile(
			join(terminalOutput, "terminal-failure.json"),
			"utf8",
		);
		const diagnostic = JSON.parse(diagnosticText);
		assert.equal(diagnostic.runtimeErrorCode, "RUNTIME_EXECUTION_FAILED");
		assert.equal(diagnostic.modelFailureCode, "request_rejected");
		assert.equal(diagnostic.submitStatus, "failed");
		assert.equal(
			diagnostic.executionId,
			JSON.parse(
				await readFile(join(terminalOutput, "submit-intent.json"), "utf8"),
			).frozen.executionId,
		);
		assert.equal(
			await readFile(join(directory, "terminal-submit-count"), "utf8"),
			"1",
		);
		assert.equal(
			await readFile(join(directory, "terminal-read-count"), "utf8"),
			"1",
		);
		assert.doesNotMatch(
			diagnosticText + earlyFailure.stdout + earlyFailure.stderr,
			/PRIVATE-JOURNAL-SENTINEL|synthetic-relay-key|synthetic-service-token/,
		);
		await assert.rejects(
			stat(join(terminalOutput, "template-model-preflight.receipt.json")),
			{ code: "ENOENT" },
		);
		if (!isCodex) {
			const output = join(directory, "expired-failed");
			const file = await save(
				"expired-failed-job.json",
				JSON.stringify({ ...job, outputDirectory: output }),
			);
			const result = run(file, "expired-failed");
			assert.equal(result.status, 1);
			const raw = await readFile(join(output, "terminal-failure.json"), "utf8");
			const failure = JSON.parse(raw);
			assert.equal(failure.replayRead, false);
			assert.equal(failure.replayHttpStatus, 403);
			assert.equal(failure.replayProtocolCode, "RUNTIME_GRANT_INVALID");
			assert.equal(failure.journalRead, true);
			assert.equal(failure.runtimeErrorCode, "RUNTIME_EXECUTION_FAILED");
			assert.equal(failure.nativeStopReason, "error");
			assert.deepEqual(failure.modelFactPhases, []);
			assert.equal(failure.modelFailureCode, undefined);
			assert.doesNotMatch(
				raw + result.stderr + result.stdout,
				/PRIVATE-JOURNAL-SENTINEL|foreign/,
			);
		}
		const foreignOutput = join(directory, "accepted-failed-foreign-output");
		const foreignJob = await save(
			"accepted-failed-foreign-job.json",
			JSON.stringify({ ...job, outputDirectory: foreignOutput }),
		);
		const foreignFailure = run(foreignJob, "accepted-failed-foreign");
		assert.equal(foreignFailure.status, 1);
		assert.match(foreignFailure.stderr, /TEMPLATE_REAL_MODEL_PREFLIGHT_FAILED/);
		await assert.rejects(stat(join(foreignOutput, "terminal-failure.json")), {
			code: "ENOENT",
		});
		for (const outcome of ["unknown", "failed", "journal-readback"]) {
			const input = await save(
				outcome + "-job.json",
				JSON.stringify({
					...job,
					outputDirectory: join(directory, outcome + "-output"),
				}),
			);
			const rejected = run(input, outcome);
			assert.equal(rejected.status, 1, rejected.stderr);
			if (outcome === "journal-readback") {
				const diagnostic = JSON.parse(rejected.stderr);
				assert.equal(diagnostic.errorName, "SyntaxError");
				assert.equal(diagnostic.stage, "actual-runtime-events");
				continue;
			}
			const expected =
				outcome === "failed"
					? { completedStatus: "failed" }
					: {
							eventType: "operation",
							kind: "model",
							phase: "unknown",
							failureCode: "response_incomplete",
							durationMs: 37,
						};
			assert.ok(
				rejected.stdout.split("\n").includes(JSON.stringify(expected)),
				rejected.stdout,
			);
			assert.doesNotMatch(
				rejected.stdout + rejected.stderr,
				/PRIVATE-JOURNAL-SENTINEL/,
			);
		}
		// A protected sender keeps the original authority after the success window and records the Runtime terminal.
		const driver = await save(
			"protected-driver.mjs",
			`
import { generateKeyPairSync } from 'node:crypto';
import { runTemplatePreflightRuntime } from ${JSON.stringify(new URL("../deploy/ack/template-model-preflight-runner.mts", import.meta.url).pathname)};
const stages = [];
let receivedAt;
try {
  await runTemplatePreflightRuntime(process.argv[2], false, {
    signingKey: generateKeyPairSync('ed25519').privateKey,
    setStage: stage => stages.push(stage),
    startForward: async () => {},
    async submit(businessRequest) {
      const response = await fetch('http://127.0.0.1:3003/internal/runtime/v4/turns', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ businessRequest }) });
      const body = await response.json();
      receivedAt = Date.now();
      // The acceptance CAS write takes four seconds and ends after the window.
      if (process.env.ACK_SDK_FIXTURE_OUTCOME === 'protected-accepted-failed-slow-store') globalThis.__advanceFixtureClock(4000);
      // A success-window timer firing while the acceptance is stored must not end the terminal wait.
      if (process.env.ACK_SDK_FIXTURE_OUTCOME === 'protected-timer-during-store') for (const fire of globalThis.__successWindowTimers) fire();
      return body;
    },
    submitReceivedAt: () => receivedAt,
  });
  console.log(JSON.stringify({ passed: true, stages }));
} catch (error) {
  console.log(JSON.stringify({ code: error.message, stages }));
  process.exitCode = 1;
}
`,
		);
		for (const [outcome, code, terminal] of [
			[
				"protected-late-unknown",
				"TEMPLATE_REAL_MODEL_DEPENDENCY_UNAVAILABLE",
				{
					submitStatus: "unknown",
					modelFailureCode: "dependency_unavailable",
					modelUnknown: true,
				},
			],
			[
				"protected-journal-unknown",
				"TEMPLATE_REAL_MODEL_DEPENDENCY_UNAVAILABLE",
				{
					submitStatus: "unknown",
					modelFailureCode: "dependency_unavailable",
					modelUnknown: true,
					journalRead: true,
				},
			],
			[
				"protected-late-completed",
				"TEMPLATE_REAL_MODEL_TURN_OVER_WINDOW",
				{
					submitStatus: "completed",
					modelFailureCode: undefined,
					modelUnknown: false,
				},
			],
			// The submit response itself reports `unknown`; the journal's model operation has no failure code.
			[
				"protected-accepted-unknown",
				"TEMPLATE_REAL_MODEL_DEPENDENCY_UNAVAILABLE",
				{
					submitStatus: "unknown",
					modelFailureCode: undefined,
					modelUnknown: true,
					overWindow: false,
					stage: "accepted-failed",
				},
			],
			// A turn whose submit response completed inside the window passes even when its replay arrives later.
			["protected-accepted-completed-late-replay", "passed", undefined],
			// A completion first received after the window is recorded even when no replay confirms it again.
			[
				"protected-accepted-completed-over-window",
				"TEMPLATE_REAL_MODEL_TURN_OVER_WINDOW",
				{
					submitStatus: "completed",
					modelFailureCode: undefined,
					modelUnknown: false,
					overWindow: true,
					replayRead: true,
					stage: "accepted-failed",
				},
			],
			[
				"protected-accepted-completed-over-window-503",
				"TEMPLATE_REAL_MODEL_TURN_OVER_WINDOW",
				{
					submitStatus: "completed",
					modelFailureCode: undefined,
					modelUnknown: false,
					overWindow: true,
					replayRead: false,
					replayHttpStatus: 503,
					stage: "accepted-failed",
				},
			],
			[
				"protected-timer-during-store",
				"TEMPLATE_REAL_MODEL_TURN_OVER_WINDOW",
				{
					submitStatus: "completed",
					modelFailureCode: undefined,
					modelUnknown: false,
				},
			],
			// A plain failure received inside the window stays a rejection even when storing it ends after the window.
			[
				"protected-accepted-failed-slow-store",
				"TEMPLATE_REAL_MODEL_PREFLIGHT_REJECTED",
				{
					submitStatus: "failed",
					modelFailureCode: undefined,
					modelUnknown: false,
					overWindow: false,
					stage: "accepted-failed",
				},
			],
			[
				"protected-accepted-unknown-late",
				"TEMPLATE_REAL_MODEL_DEPENDENCY_UNAVAILABLE",
				{
					submitStatus: "unknown",
					modelFailureCode: undefined,
					modelUnknown: true,
					overWindow: true,
					stage: "accepted-failed",
				},
			],
			[
				"protected-crossing-unknown",
				"TEMPLATE_REAL_MODEL_DEPENDENCY_UNAVAILABLE",
				{
					submitStatus: "unknown",
					modelFailureCode: "dependency_unavailable",
					modelUnknown: true,
					overWindow: true,
					stage: "actual-runtime-events",
				},
			],
			// An over-window failure with another model cause stays a plain rejection.
			[
				"protected-late-rejected",
				"TEMPLATE_REAL_MODEL_PREFLIGHT_REJECTED",
				{
					submitStatus: "failed",
					modelFailureCode: "request_rejected",
					modelUnknown: false,
				},
			],
			[
				"protected-unconfirmed",
				"TEMPLATE_REAL_MODEL_TERMINAL_UNCONFIRMED",
				undefined,
			],
		]) {
			const output = join(directory, outcome + "-output");
			const {
				relayKeyFile: _relay,
				grantPrivateKeyFile: _grant,
				...protectedJob
			} = job;
			const input = await save(
				outcome + "-job.json",
				JSON.stringify({
					...protectedJob,
					namespace: "agent-infra",
					protectedValidationId: "template-validation-" + outcome,
					outputDirectory: output,
				}),
			);
			const result = spawnSync(
				process.execPath,
				["--import", preload, driver, input],
				{
					encoding: "utf8",
					timeout: 15_000,
					env: {
						...process.env,
						ACK_SDK_RUNNER_FIXTURE: fixtureFile,
						ACK_SDK_FIXTURE_OUTCOME: outcome,
						AGENT_INFRA_PRODUCTION_PHASE: "apply",
					},
				},
			);
			const reported = JSON.parse(result.stdout.trim().split("\n").at(-1));
			if (code === "passed") {
				assert.equal(result.status, 0, result.stdout + result.stderr);
				assert.equal(reported.passed, true);
				const receipt = JSON.parse(
					await readFile(
						join(output, "template-model-preflight.receipt.json"),
						"utf8",
					),
				);
				assert.equal(receipt.replyMatched, true);
				await assert.rejects(stat(join(output, "terminal-failure.json")), {
					code: "ENOENT",
				});
				continue;
			}
			assert.equal(result.status, 1, result.stdout + result.stderr);
			assert.equal(reported.code, code, result.stdout + result.stderr);
			assert.ok(
				reported.stages.includes(terminal?.stage ?? "terminal-wait"),
				reported.stages.join(","),
			);
			if (!terminal) {
				await assert.rejects(stat(join(output, "terminal-failure.json")), {
					code: "ENOENT",
				});
				continue;
			}
			const raw = await readFile(join(output, "terminal-failure.json"), "utf8");
			const recorded = JSON.parse(raw);
			assert.equal(recorded.executionId, "template-validation-" + outcome);
			assert.equal(recorded.hostSessionRef, "host-session");
			assert.equal(recorded.overWindow, terminal.overWindow ?? true);
			assert.equal(recorded.modelUnknown, terminal.modelUnknown);
			assert.equal(recorded.submitStatus, terminal.submitStatus);
			assert.equal(recorded.modelFailureCode, terminal.modelFailureCode);
			if (terminal.journalRead) assert.equal(recorded.journalRead, true);
			if (terminal.replayRead !== undefined)
				assert.equal(recorded.replayRead, terminal.replayRead);
			if (terminal.replayHttpStatus)
				assert.equal(recorded.replayHttpStatus, terminal.replayHttpStatus);
			assert.doesNotMatch(
				raw + result.stdout + result.stderr,
				/PRIVATE-JOURNAL-SENTINEL|synthetic-relay-key|synthetic-service-token/,
			);
		}
		// Only the runner's terminal deadline bounds the production submit, so a submit response after Undici's default timeouts is recorded.
		const productionDriver = await save(
			"protected-production-driver.mjs",
			`
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import { persistProtectedTemplateFailure, runProtectedTemplateRuntime } from ${JSON.stringify(new URL("../deploy/ack/template-preflight-production.ts", import.meta.url).pathname)};
const job = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const { pod } = JSON.parse(fs.readFileSync(process.env.ACK_SDK_RUNNER_FIXTURE, 'utf8'));
const stages = [];
const ledger = [];
const store = {
  async recordTerminal(_tuple, attemptId, terminal) {
    ledger.push([attemptId, 'terminal', terminal.outcome, ...(terminal.evidenceSha256 ? ['evidence'] : [])].join(':'));
  },
};
const measurement = { store, tuple: {}, attemptId: 'attempt-1', validationId: job.protectedValidationId };
let code;
try {
  await runProtectedTemplateRuntime({
    generatedJob: process.argv[2], privateKey: generateKeyPairSync('ed25519').privateKey, measurement,
    podUid: pod.metadata.uid,
    job: { agentId: job.agentId, grantIssuer: job.grantIssuer, grantKeyId: job.grantKeyId, modelOptionId: job.modelOptionId,
      reasoningLevel: job.reasoningLevel, runtimeBaseUrl: job.runtimeBaseUrl, workerId: job.workerId },
    serviceToken: 'synthetic-service-token', relayCredential: 'fixture-relay-credential',
    setStage: stage => stages.push(stage),
    startForward: async () => {}, checkSend() { ledger.push('send'); },
  });
} catch (error) {
  code = error.message;
}
// The failure path ends this run's attempt as failed, with the Runtime terminal digest when it was recorded.
await persistProtectedTemplateFailure(measurement, { outputDirectory: job.outputDirectory, sourceCommit: job.sourceCommit, imageDigest: job.imageDigest })
  .catch(() => ledger.push('unrecorded'));
console.log(JSON.stringify({ code, stages, ledger }));
`,
		);
		for (const [outcome, code, stage, ledger] of [
			// The submit response reports the Runtime's unknown terminal 360 s after it was sent.
			[
				"protected-production-late-unknown",
				"TEMPLATE_REAL_MODEL_DEPENDENCY_UNAVAILABLE",
				"accepted-failed",
				["attempt-1:terminal:failed:evidence"],
			],
			// No submit response arrives before the terminal deadline; the runner ends the submit and the attempt is a failure without evidence.
			[
				"protected-production-submit-unconfirmed",
				"TEMPLATE_REAL_MODEL_TERMINAL_UNCONFIRMED",
				"runtime-submit",
				["attempt-1:terminal:failed"],
			],
		]) {
			const output = join(directory, outcome + "-output");
			const {
				relayKeyFile: _relay,
				grantPrivateKeyFile: _grant,
				...protectedJob
			} = job;
			const input = await save(
				outcome + "-job.json",
				JSON.stringify({
					...protectedJob,
					namespace: "agent-infra",
					protectedValidationId: "template-validation-" + outcome,
					outputDirectory: output,
				}),
			);
			const result = spawnSync(
				process.execPath,
				["--import", preload, productionDriver, input],
				{
					encoding: "utf8",
					timeout: 30_000,
					env: {
						...process.env,
						ACK_SDK_RUNNER_FIXTURE: fixtureFile,
						ACK_SDK_FIXTURE_OUTCOME: outcome,
						AGENT_INFRA_PRODUCTION_PHASE: "apply",
					},
				},
			);
			assert.equal(result.status, 0, result.stdout + result.stderr);
			const reported = JSON.parse(result.stdout.trim().split("\n").at(-1));
			assert.equal(reported.code, code, result.stdout + result.stderr);
			assert.ok(reported.stages.includes(stage), reported.stages.join(","));
			assert.deepEqual(reported.ledger, ["send", ...ledger]);
			assert.doesNotMatch(
				result.stdout + result.stderr,
				/PRIVATE-JOURNAL-SENTINEL|synthetic-relay-key|synthetic-service-token|fixture-relay-credential/,
			);
			if (code === "TEMPLATE_REAL_MODEL_TERMINAL_UNCONFIRMED") {
				await assert.rejects(stat(join(output, "terminal-failure.json")), {
					code: "ENOENT",
				});
				continue;
			}
			const recorded = JSON.parse(
				await readFile(join(output, "terminal-failure.json"), "utf8"),
			);
			assert.equal(recorded.executionId, "template-validation-" + outcome);
			assert.equal(recorded.hostSessionRef, "host-session");
			assert.equal(recorded.submitStatus, "unknown");
			assert.equal(recorded.overWindow, true);
			assert.equal(recorded.modelUnknown, true);
			assert.equal(recorded.modelFailureCode, "dependency_unavailable");
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

test("Pi SDK container mounts only its workspace, state and scoped launch channel", () => {
	const job = {
		...baseJob,
		resourceProfileRef: "pi-test",
		storageClassName: "disk",
		storageSize: "1Gi",
		modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
		dnsEgress: [{ ip: "192.0.2.2" }],
		templateId: "pi",
		driver: "pi",
		transport: "paseo-sdk-pod",
	};
	const { pod } = renderTemplatePreflightPod({
		job,
		owner: "pi-test",
		publicKey: "public",
		modelConfig: "{}",
		serviceToken: "test",
	});
	const [host, pi] = pod.spec.containers;
	assert.equal(pi.image, host.image);
	assert.equal(pi.env, undefined);
	assert.equal(pod.spec.shareProcessNamespace, false);
	assert.deepEqual(
		pi.volumeMounts
			.filter((m) => m.name === "data")
			.map((m) => m.subPath)
			.sort(),
		["pi-paseo-state", "pi-paseo-workspaces"],
	);
	assert.deepEqual(
		pi.volumeMounts
			.filter((m) => m.name === "pi-requests")
			.map((m) => m.readOnly),
		[true],
	);
	assert.equal(pi.securityContext.allowPrivilegeEscalation, false);
	for (const c of [host, pi]) assert.equal(c.resources.limits.cpu, "500m");
});
test("Pi validation receipt keeps the execution and its verified SDK transport", () => {
	const measured = {
		templateId: "pi",
		executionId: "e",
		transport: "paseo-sdk-pod",
		transportEvidence: "original-pi-driver-session",
	};
	const receipt = templatePreflightValidationReceipt(measured);
	assert.equal(receipt.schemaVersion, 3);
	assert.equal(receipt.executionId, "e");
	assert.equal(receipt.transport, "paseo-sdk-pod");
	assert.equal(receipt.transportEvidence, measured.transportEvidence);
	assert.throws(() =>
		templatePreflightValidationReceipt({
			...measured,
			transportEvidence: undefined,
		}),
	);
});

test("SDK session proof reads only original model facts and keeps other journal contents private", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-proof-")));
	try {
		const ref = "aa123456-1234-1234-1234-123456789012";
		const binding = {
			ref,
			agentId: "a",
			conversationId: "c",
			sessionGeneration: 1,
		};
		await mkdir(join(root, ref));
		await writeFile(
			join(root, "index.json"),
			JSON.stringify({ sessions: [binding] }),
		);
		const file = join(root, ref, "state.json");
		const state = {
			binding,
			nativeId: "paseo:" + ref,
			messages: ["PRIVATE-JOURNAL-SENTINEL"],
			turns: [
				{
					turnId: "t",
					executionId: "e",
					status: "completed",
					configVersion: "v",
					operationFacts: [
						{ kind: "model", phase: "completed", operationRef: "model-1" },
						{ kind: "tool", summary: "PRIVATE-JOURNAL-SENTINEL" },
					],
				},
			],
		};
		const script = await readFile(
			new URL("../deploy/ack/pi-session-proof.cjs", import.meta.url),
			"utf8",
		);
		const run = (mode, ...args) =>
			spawnSync(
				process.execPath,
				[
					"-e",
					script,
					root,
					"a",
					"c",
					"1",
					"e",
					"t",
					"v",
					...(mode ? [mode, ...args] : []),
				],
				{ encoding: "utf8" },
			);
		await writeFile(file, JSON.stringify(state));
		assert.equal(run().stdout, "1");
		assert.deepEqual(JSON.parse(run("model-facts").stdout), [
			{ kind: "model", phase: "completed", operationRef: "model-1" },
		]);
		const failed = {
			...state.turns[0],
			status: "failed",
			operationFacts: [
				{
					kind: "model",
					phase: "unknown",
					failureCode: "dependency_unavailable",
				},
			],
			events: [
				{
					executionId: "e",
					type: "error",
					payload: {
						code: "RUNTIME_DEPENDENCY_UNAVAILABLE",
						message: "PRIVATE-JOURNAL-SENTINEL",
					},
				},
			],
		};
		await writeFile(file, JSON.stringify({ ...state, turns: [failed] }));
		const failedProof = run("failed-turn", '["dependency_unavailable"]');
		assert.equal(failedProof.status, 0);
		assert.equal(failedProof.stderr, "");
		assert.deepEqual(JSON.parse(failedProof.stdout), {
			modelFailureCode: "dependency_unavailable",
			modelFactPhases: ["unknown"],
			runtimeErrorCode: "RUNTIME_DEPENDENCY_UNAVAILABLE",
		});
		for (const content of [
			"PRIVATE-JOURNAL-SENTINEL",
			JSON.stringify({ ...state, nativeId: "legacy" }),
			JSON.stringify({
				...state,
				turns: [{ ...state.turns[0], turnId: "another" }],
			}),
			JSON.stringify({
				...state,
				binding: { ...binding, conversationId: "foreign-conversation" },
			}),
			JSON.stringify({ ...state, turns: [state.turns[0], state.turns[0]] }),
		]) {
			await writeFile(file, content);
			for (const mode of [undefined, "model-facts"]) {
				const result = run(mode);
				assert.equal(result.status, 1);
				assert.equal(result.stdout + result.stderr, "");
			}
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("preflight target provenance binds the real cluster, namespace UID and installation before and after execution", () => {
	const target = {
		sourceCommit: baseJob.sourceCommit,
		clusterUid: "cluster-a",
		namespace: baseJob.namespace,
		namespaceUid: "namespace-a",
		installationId: "installation-a",
	};
	const job = { ...baseJob, validationContext: target };
	const cluster = { metadata: { uid: target.clusterUid } };
	const namespace = {
		metadata: {
			name: target.namespace,
			uid: target.namespaceUid,
			labels: { "agent-infra.agora.io/bootstrap-id": target.installationId },
		},
	};
	assert.deepEqual(
		preflight.assertTemplatePreflightTarget(job, cluster, namespace),
		target,
	);
	for (const actual of [
		{ ...namespace, metadata: { ...namespace.metadata, uid: "replaced" } },
		{
			...namespace,
			metadata: {
				...namespace.metadata,
				labels: { "agent-infra.agora.io/bootstrap-id": "foreign" },
			},
		},
		{
			...namespace,
			metadata: {
				...namespace.metadata,
				deletionTimestamp: "2026-11-11T00:00:00Z",
			},
		},
	])
		assert.throws(
			() => preflight.assertTemplatePreflightTarget(job, cluster, actual),
			/PREFLIGHT_TARGET_INVALID/,
		);
	assert.throws(
		() =>
			preflight.assertTemplatePreflightTarget(
				job,
				{ metadata: { uid: "other-cluster" } },
				namespace,
			),
		/PREFLIGHT_TARGET_INVALID/,
	);
	assert.throws(
		() =>
			preflight.assertTemplatePreflightTarget(
				{ ...job, sourceCommit: "f".repeat(40) },
				cluster,
				namespace,
			),
		/PREFLIGHT_TARGET_INVALID/,
	);
});

const ecsJob = {
	...baseJob,
	expectedNodePrefix: "cn-hangzhou.10.0.1.219",
	placement: {
		nodeSelector: {
			"kubernetes.io/hostname": "cn-hangzhou.10.0.1.219",
			"kubernetes.io/arch": "amd64",
			"kubernetes.io/os": "linux",
		},
	},
};
test("accepts an explicitly pinned ECS template preflight", () => {
	assert.equal(
		validateTemplatePreflightJob(ecsJob).expectedNodePrefix,
		ecsJob.placement.nodeSelector["kubernetes.io/hostname"],
	);
});
for (const prefix of [undefined, "", "cn-hangzhou.", "other-node"]) {
	test(`rejects ECS placement without exact node evidence: ${prefix}`, () => {
		assert.throws(() =>
			validateTemplatePreflightJob({ ...ecsJob, expectedNodePrefix: prefix }),
		);
	});
}
for (const key of [
	"kubernetes.io/hostname",
	"kubernetes.io/arch",
	"kubernetes.io/os",
]) {
	test(`rejects ECS placement missing ${key}`, () => {
		const nodeSelector = { ...ecsJob.placement.nodeSelector };
		delete nodeSelector[key];
		assert.throws(() =>
			validateTemplatePreflightJob({ ...ecsJob, placement: { nodeSelector } }),
		);
	});
}

const expectedPod = {
	name: "ack-preflight-claude-fixture",
	owner: "fixture-owner",
};
const startupPod = {
	metadata: {
		name: expectedPod.name,
		namespace: baseJob.namespace,
		uid: "pod-uid-3771",
		creationTimestamp: "2026-10-30T00:00:00Z",
		labels: {
			"agent-infra.validation-source": baseJob.sourceCommit,
			"agent-infra.validation-owner": expectedPod.owner,
			"agent-infra.validation-scope": baseJob.scope,
		},
	},
	spec: { containers: [{ name: "runtime", image: baseJob.imageReference }] },
	status: {
		containerStatuses: [
			{
				name: "runtime",
				state: { running: { startedAt: "2026-10-30T00:00:10Z" } },
			},
		],
		conditions: [
			{
				type: "Ready",
				status: "True",
				lastTransitionTime: "2026-10-30T00:00:12Z",
			},
		],
	},
};
const event = (reason, at = "2026-10-30T00:00:01Z", extra = {}) => ({
	involvedObject: { kind: "Pod", uid: startupPod.metadata.uid },
	type: "Normal",
	reason,
	eventTime: at,
	...extra,
});
const project = (events, pod = startupPod, job = baseJob) =>
	projectPodStartupReceipt({ job, expectedPod, pod, events });

test("startup receipt distinguishes partial cache hits from real image presence", () => {
	const receipt = project([
		event("SuccessfulHitImageCache"),
		event("ImageCacheNotFullMatch"),
		event("ImageCacheAutoCreated"),
		event("ImageCacheAutoEliminated"),
		event("Pulling"),
		event("Pulled", "2026-10-30T00:00:05Z"),
	]);
	assert.equal(receipt.sourceCommit, baseJob.sourceCommit);
	assert.equal(receipt.imageDigest, baseJob.imageDigest);
	assert.match(receipt.podUidSha256, /^[a-f0-9]{64}$/u);
	assert.deepEqual(receipt.durationsSeconds, {
		createToContainer: 10,
		createToReady: 12,
		containerToReady: 2,
	});
	assert.deepEqual(receipt.cache, {
		hit: true,
		partialMatch: true,
		autoCreated: true,
		autoEvicted: true,
		imageAlreadyPresent: false,
	});
	assert.deepEqual(receipt.pull, { status: "observed", seconds: 4 });
	const already = project([
		event("Pulled", "2026-10-30T00:00:05Z", {
			message: `Container image "${baseJob.imageReference}" already present on machine`,
		}),
	]);
	assert.equal(already.cache.imageAlreadyPresent, true);
	assert.deepEqual(already.pull, { status: "unknown", seconds: null });
	assert.equal(
		project([event("SuccessfulHitImageCache")]).cache.imageAlreadyPresent,
		null,
	);
});

test("missing events and wrong-UID events cannot manufacture a cache miss or pull proof", () => {
	for (const events of [
		undefined,
		[],
		[
			event("Pulled", undefined, {
				involvedObject: { kind: "Pod", uid: "another-pod" },
			}),
		],
	]) {
		const receipt = project(events);
		assert.equal(
			receipt.eventRead,
			events === undefined ? "unavailable" : "unknown",
		);
		assert.deepEqual(receipt.cache, {
			hit: null,
			partialMatch: null,
			autoCreated: null,
			autoEvicted: null,
			imageAlreadyPresent: null,
		});
		assert.deepEqual(receipt.pull, { status: "unknown", seconds: null });
	}
});

test("startup binding rejects wrong owner, name, source, image, or extra containers", () => {
	for (const mutate of [
		(pod) => {
			pod.metadata.name = "ack-preflight-other";
		},
		(pod) => {
			pod.metadata.namespace = "another-namespace";
		},
		(pod) => {
			pod.metadata.labels["agent-infra.validation-owner"] = "another-owner";
		},
		(pod) => {
			pod.metadata.labels["agent-infra.validation-source"] = "f".repeat(40);
		},
		(pod) => {
			pod.spec.containers[0].image = "wrong-image";
		},
		(pod) => {
			pod.spec.containers.push({ ...pod.spec.containers[0] });
		},
		(pod) => {
			delete pod.metadata.uid;
		},
	]) {
		const pod = structuredClone(startupPod);
		mutate(pod);
		assert.throws(() => project([], pod), /STARTUP_RECEIPT_BINDING_INVALID/u);
	}
	assert.throws(
		() => project([], startupPod, { ...baseJob, sourceCommit: "f".repeat(40) }),
		/STARTUP_RECEIPT_BINDING_INVALID/u,
	);
});

test("missing, invalid, backwards, or unbounded times remain diagnostic unknown", () => {
	for (const invalid of [
		undefined,
		"private-secret-value",
		"2026-02-30T00:00:00Z",
		"2026-10-29T00:00:00Z",
		"2026-11-30T00:00:00Z",
	]) {
		const pod = structuredClone(startupPod);
		pod.status.conditions[0].lastTransitionTime = invalid;
		const receipt = project([], pod);
		assert.equal(receipt.timingReadback, "unknown");
		assert.deepEqual(receipt.durationsSeconds, {
			createToContainer: null,
			createToReady: null,
			containerToReady: null,
		});
	}
	for (const events of [
		[event("Pulling", "bad-time"), event("Pulled", "2026-10-30T00:00:05Z")],
		[
			event("Pulling", "2026-10-30T00:00:05Z"),
			event("Pulled", "2026-10-30T00:00:01Z"),
		],
		[event("Pulling"), event("Pulled", "2026-11-30T00:00:05Z")],
	])
		assert.deepEqual(project(events).pull, {
			status: "unknown",
			seconds: null,
		});
});

test("startup projection outputs only allowlisted fields even from sensitive events", () => {
	const marker = "private-secret-cache-id-message";
	const pod = structuredClone(startupPod);
	pod.spec.containers[0].env = [{ name: "TOKEN", value: marker }];
	const receipt = project(
		[
			event("SuccessfulHitImageCache", undefined, {
				message: marker,
				metadata: { name: marker },
				count: marker,
			}),
			event(marker, undefined, { message: marker }),
			event("Pulled", undefined, {
				message: `Container image "${marker}" already present on machine`,
			}),
		],
		pod,
	);
	const serialized = JSON.stringify(receipt);
	for (const raw of [
		marker,
		pod.metadata.name,
		pod.metadata.namespace,
		pod.metadata.uid,
		expectedPod.owner,
		baseJob.imageReference,
	])
		assert.equal(serialized.includes(raw), false);
	assert.equal(receipt.cache.imageAlreadyPresent, null);
});

test("an already-present message with invalid event times cannot prove cache or image state", () => {
	const message = `Container image "${baseJob.imageReference}" already present on machine`;
	for (const invalid of [
		{ eventTime: "invalid-time" },
		{ eventTime: "2026-10-29T00:00:00Z" },
		{ eventTime: "2026-10-30T00:00:13Z" },
		{
			firstTimestamp: "2026-10-30T00:00:05Z",
			lastTimestamp: "2026-10-30T00:00:01Z",
		},
		{
			firstTimestamp: "2026-10-30T00:00:01Z",
			lastTimestamp: "2026-10-30T00:00:05Z",
			eventTime: "invalid-time",
		},
	]) {
		const receipt = project([
			event("SuccessfulHitImageCache"),
			event("Pulled", undefined, { message, ...invalid }),
		]);
		assert.equal(receipt.eventRead, "unknown");
		assert.equal(receipt.cache.imageAlreadyPresent, null);
		assert.equal(receipt.cache.hit, null);
		assert.deepEqual(receipt.pull, { status: "unknown", seconds: null });
	}
});

test("template readiness budget defaults and bounds are validated without changing the input", () => {
	assert.equal(
		validateTemplatePreflightJob(baseJob).podReadyTimeoutSeconds,
		900,
	);
	assert.equal(Object.hasOwn(baseJob, "podReadyTimeoutSeconds"), false);
	for (const value of [60, 900, 1800, 2700])
		assert.equal(
			validateTemplatePreflightJob({
				...baseJob,
				podReadyTimeoutSeconds: value,
			}).podReadyTimeoutSeconds,
			value,
		);
	for (const value of [
		null,
		0,
		59,
		2701,
		60.5,
		"900",
		true,
		Number.NaN,
		Number.POSITIVE_INFINITY,
	])
		assert.throws(
			() =>
				validateTemplatePreflightJob({
					...baseJob,
					podReadyTimeoutSeconds: value,
				}),
			/POD_READY_TIMEOUT_INVALID/u,
		);
});

test("template preflight accepts only an explicit local forwarding port in its reserved range", () => {
	assert.equal(preflightLocalPort("35000"), 35000);
	assert.equal(preflightLocalPort("35999"), 35999);
	for (const value of ["34999", "36000", "35000.5", "port", null, true])
		assert.throws(() => preflightLocalPort(value), /PREFLIGHT_PORT_INVALID/u);
});

async function listenOnFixtureForwardPort(server) {
	const start = preflightLocalPort() - 35000;
	for (let offset = 0; offset < 1000; offset++) {
		const port = 35000 + ((start + offset) % 1000);
		server.listen(port, "127.0.0.1");
		try {
			await once(server, "listening");
		} catch (error) {
			if (error?.code !== "EADDRINUSE") throw error;
			continue;
		}
		return port;
	}
	throw new Error("No loopback port available for the preflight fixture");
}

const modelUnknown = "TEMPLATE_PREFLIGHT_MODEL_FACT_UNKNOWN";
const nativeModelDiagnosticScenarios = {
	"ready-terminal-native-http": `${modelUnknown}_UPSTREAM_HTTP_5XX`,
	"ready-terminal-native-transport": `${modelUnknown}_TRANSPORT`,
	"ready-terminal-native-stream": `${modelUnknown}_RESPONSE_VALIDATION`,
	"ready-terminal-native-content-type": `${modelUnknown}_RESPONSE_VALIDATION`,
	"ready-terminal-native-missing-diagnostic": modelUnknown,
	"ready-terminal-native-diagnostic-budget": modelUnknown,
	"ready-terminal-native-diagnostic-session-drift": modelUnknown,
	"ready-terminal-native-diagnostic-turn-drift": modelUnknown,
	"ready-terminal-native-diagnostic-pod-drift": modelUnknown,
	"ready-terminal-native-diagnostic-model-drift": modelUnknown,
	"ready-terminal-native-diagnostic-fact-drift": modelUnknown,
	"ready-terminal-native-diagnostic-ambiguous": modelUnknown,
	"ready-terminal-native-diagnostic-wrong-attempt": modelUnknown,
	"ready-terminal-native-diagnostic-other-execution": modelUnknown,
	"ready-terminal-native-diagnostic-invalid-state": modelUnknown,
	"ready-terminal-native-diagnostic-malicious": modelUnknown,
	"ready-terminal-native-diagnostic-inconsistent": modelUnknown,
	"ready-terminal-native-response-usage-mismatch": modelUnknown,
	"ready-terminal-native-fact-usage-mismatch": modelUnknown,
	"ready-terminal-native-replay-child-fact": modelUnknown,
	"ready-terminal-native-replay-conflicting-terminal": modelUnknown,
};

test("preview FD4 accepts the fixed Claude evidence code only on a complete terminal record", () => {
	const code = "TEMPLATE_PREFLIGHT_MODEL_FACT_UNKNOWN_UPSTREAM_HTTP_5XX";
	const line = `TEMPLATE_PREFLIGHT_FAILED stage=terminal-evidence code=${code}\n`;
	assert.deepEqual(readPreviewPreflightFailure(1, line), {
		stage: "terminal-evidence",
		code,
	});
	assert.equal(readPreviewPreflightFailure(0, line), undefined);
	assert.equal(readPreviewPreflightFailure(2, line), undefined);
	assert.equal(
		readPreviewPreflightFailure(
			1,
			line.replace("terminal-evidence", "runtime-submit"),
		),
		undefined,
	);
	assert.equal(readPreviewPreflightFailure(1, line.trimEnd()), undefined);
	assert.equal(readPreviewPreflightFailure(1, line + line), undefined);
	assert.equal(
		readPreviewPreflightFailure(1, line.replace("\n", `${"A".repeat(192)}\n`)),
		undefined,
	);
});

const terminalDiagnostics = {
	...nativeModelDiagnosticScenarios,
	"ready-terminal-sdk-turn-binding": "TEMPLATE_PREFLIGHT_BINDING_INVALID",
	"ready-terminal-sdk-session-binding": "TEMPLATE_PREFLIGHT_BINDING_INVALID",
	"ready-terminal-sdk-read": "TEMPLATE_PREFLIGHT_MODEL_FACT_READ_FAILED",
	"ready-terminal-sdk-resume": "TEMPLATE_PREFLIGHT_EVENTS_READ_FAILED",
	"ready-terminal-unknown": "TEMPLATE_PREFLIGHT_RUNTIME_UNKNOWN",
	"ready-terminal-failed": "TEMPLATE_PREFLIGHT_RUNTIME_FAILED",
	"ready-terminal-cancelled": "TEMPLATE_PREFLIGHT_RUNTIME_CANCELLED",
	"ready-terminal-error-then-failed": "TEMPLATE_PREFLIGHT_RUNTIME_FAILED",
	"ready-terminal-error-unconfirmed":
		"TEMPLATE_REAL_MODEL_TERMINAL_UNCONFIRMED",
	"ready-terminal-model-failed": "TEMPLATE_PREFLIGHT_MODEL_FACT_FAILED",
	"ready-terminal-model-unknown": "TEMPLATE_PREFLIGHT_MODEL_FACT_UNKNOWN",
	"ready-terminal-model-missing": "TEMPLATE_PREFLIGHT_MODEL_FACT_MISSING",
	"ready-terminal-model-read": "TEMPLATE_PREFLIGHT_MODEL_FACT_READ_FAILED",
	"ready-terminal-reply": "TEMPLATE_PREFLIGHT_REPLY_MISMATCH",
	"ready-terminal-read": "TEMPLATE_PREFLIGHT_EVENTS_READ_FAILED",
	"ready-terminal-replay": "TEMPLATE_RUNTIME_REPLAY_INVALID",
	"ready-terminal-binding": "TEMPLATE_PREFLIGHT_BINDING_INVALID",
	"ready-terminal-write": "TEMPLATE_PREFLIGHT_EVIDENCE_WRITE_FAILED",
};

async function verifyInitialCleanup({
	cleanup,
	writerLog,
	state,
	output,
	pod,
	calls,
	deleted,
}) {
	const hash = (value) => createHash("sha256").update(value).digest("hex");
	const execution =
		"template-validation-" + writerLog.split("\n")[0].split("measure=")[1];
	const prefix = "initial-preflight executionSha256=" + hash(execution) + " ";
	const ledger = await readFile(join(output, "owned-resource-identities.json"));
	const { owner, resources } = JSON.parse(ledger);
	assert.equal(owner, pod.metadata.labels["agent-infra.validation-owner"]);
	assert(!writerLog.includes(owner));
	const order = [
		"Pod",
		"Secret",
		"PersistentVolumeClaim",
		"NetworkPolicy",
		"ServiceAccount",
	];
	const before = await readFile(state + ".before-cleanup", "utf8");
	assert(writerLog.startsWith(before));
	assert.equal(calls.filter((args) => args.includes("port-forward")).length, 1);
	assert.equal(calls.filter(([method]) => method === "POST").length, 0);
	assert(
		!calls
			.flat()
			.some((arg) => arg.startsWith("--from-file=model-credential=")),
	);
	assert.deepEqual(
		(await readdir(output)).filter(
			(name) =>
				name === "in-flight.json" ||
				name.startsWith("template-model-") ||
				name.startsWith("runtime-capacity"),
		),
		[],
	);
	const intent = join(output, "submit-intent.json");
	if (cleanup === "forward-lost") {
		await assert.rejects(stat(intent), { code: "ENOENT" });
		assert(!before.includes("intentSha256"));
	} else {
		const config = pod.spec.containers[0].env.find(
			(entry) => entry.name === "AGENT_INFRA_RUNTIME_MODEL_CONFIG",
		).value;
		const bytes = await readFile(intent);
		assert.equal(JSON.parse(bytes).frozen.executionId, execution);
		assert(
			before.includes(
				prefix +
					"PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE intentSha256=" +
					hash(bytes) +
					" modelConfigSha256=" +
					hash(config) +
					"\n",
			),
		);
	}
	const blocked = cleanup === "no-version" || cleanup === "lost-delete";
	const observed = blocked ? ["Pod"] : order;
	const removed = observed.filter(
		(kind) =>
			!(
				cleanup === "no-version" ||
				(cleanup === "absent" && kind === "Secret") ||
				(cleanup === "wrong-target" && kind !== "Pod")
			),
	);
	assert.deepEqual(
		deleted,
		removed.map((kind) => [
			"--raw",
			(kind === "NetworkPolicy" ? "/apis/networking.k8s.io/v1" : "/api/v1") +
				"/namespaces/" +
				pod.metadata.namespace +
				"/" +
				(kind === "NetworkPolicy"
					? "networkpolicies"
					: kind.toLowerCase() + "s") +
				"/" +
				pod.metadata.name,
		]),
	);
	const uid = (kind) =>
		kind === "Pod" ? "fixture-pod-uid" : "fixture-" + kind;
	if (removed.length)
		assert.deepEqual(
			(await readFile(state + ".deletes", "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line).preconditions),
			removed.map((kind) => ({
				uid: uid(kind),
				resourceVersion: "observed-" + kind,
			})),
		);
	const snapshots = writerLog
		.split("\n")
		.filter((line) => line.startsWith(prefix + "resourcesSha256="));
	assert.equal(snapshots.length, 1 + observed.length);
	assert(before.endsWith(snapshots[0] + "\n"));
	assert(
		snapshots[0].includes(
			cleanup === "forward-lost"
				? " stage=port-forward code=CONNECTION_ERROR "
				: " stage=runtime-submit code=PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE ",
		),
	);
	const states = Object.fromEntries(order.map((kind) => [kind, "created"]));
	for (const [index, line] of snapshots.entries()) {
		if (index) {
			const kind = observed[index - 1];
			states[kind] =
				blocked || (cleanup === "wrong-target" && kind !== "Pod")
					? "cleanup-unverified"
					: removed.includes(kind)
						? "deleted"
						: "absent";
		}
		assert(
			line.endsWith(
				order
					.map(
						(kind) => " " + kind + "=" + states[kind] + ":" + hash(uid(kind)),
					)
					.join(""),
			),
		);
	}
	assert(
		snapshots
			.at(-1)
			.startsWith(prefix + "resourcesSha256=" + hash(ledger) + " "),
	);
	assert.deepEqual(
		Object.fromEntries(resources.map((item) => [item.kind, item.state])),
		states,
	);
	const last = writerLog.split("\n").at(-3);
	if (cleanup === "lost-intent" || cleanup === "forward-lost")
		assert.equal(last, "initial-model-egress unavailable");
	else {
		const reported = JSON.parse(last.slice("initial-model-egress ".length));
		assert.equal(reported.submitted, "unknown");
		assert.deepEqual(reported.cleanup, { sha256: hash(ledger), states });
	}
}

for (const scenario of [
	"ready-p3-result-absent",
	"ready-p3-result-no-version",
	"ready-p3-result-wrong-target",
	"ready-p3-result-lost-delete",
	"ready-p3-result-lost-intent",
	"ready-p3-result-forward-lost",
	"default-wait-failed",
	"custom-wait-failed",
	"unsafe-reason",
	"readback-failed",
	"identity-drift",
	"ready-continues",
	"ready-p3-nonfixed",
	"ready-p3-wrong-signer",
	"ready-p3-wrong-ready-key",
	"ready-p3-wrong-container",
	"ready-p3-swapped-runner",
	"ready-p3-swapped-intent",
	"ready-p3-intent-interrupted",
	"ready-p3-intent-reentry",
	"ready-named-stdio",
	"ready-named-companion",
	"ready-named-claude-stdio",
	"ready-named-stdio-forward-lost",
	"ready-named-companion-forward-lost",
	"ready-named-checkpoint-only",
	"ready-p3-forward-lost",
	"ready-p3-before-submit",
	"ready-p3-install-v4",
	"ready-p3-reviewed",
	"ready-p3-reviewed-bare",
	"ready-p3-reviewed-batch",
	"ready-p3-reviewed-activation",
	"ready-p3-reviewed-outer",
	"ready-p3-reviewed-create",
	"ready-p3-reviewed-runner-lost",
	"ready-p3-reviewed-intent",
	"ready-p3-egress",
	"ready-p3-native-egress",
	"ready-p3-egress-selector",
	"ready-terminal-p3-wrong-attempt",
	"ready-terminal-p3-after-submit",
	"ready-terminal-p3-checkpoint-only",
	"ready-terminal-p3-malformed",
	"ready-terminal-p3-completed",
	"ready-terminal-p3-wrong-session",
	"ready-terminal-p3-wrong-operation",
	"ready-forward-after-submit",
	...Object.keys(terminalDiagnostics),
	"ready-missing-result",
	"ready-invalid-diagnostic",
	"ready-runner-signal",
	"ready-wrong-runner-uid",
	"ready-forward-occupied",
	"ready-forward-interrupted",
	"ready-hash-mismatch",
	"ready-events-unavailable",
	"ready-events-other-pod",
	"invalid-budget",
]) {
	const cleanup =
		scenario.startsWith("ready-p3-result-") &&
		scenario.slice("ready-p3-result-".length);
	test(`template readiness executes and cleans its owned resources: ${scenario}`, async (t) => {
		const directory = await realpath(
			await mkdtemp(join(tmpdir(), "ack-ready-")),
		);
		t.after(() => rm(directory, { recursive: true, force: true }));
		const reviewed = scenario.startsWith("ready-p3-reviewed");
		const fault = reviewed && scenario.slice("ready-p3-reviewed-".length);
		const beforeFork =
			fault === "bare" || fault === "batch" || fault === "activation";
		const beforeRunner = fault === "outer" || fault === "create";
		const beforeForward = beforeRunner || fault === "runner-lost";
		const install = scenario === "ready-p3-install-v4" || reviewed;
		const app = install ? await fixedP3App(directory) : p3AppSource;
		const source = cleanup ? await fixedP3App(directory) : app;
		if (!source)
			return t.skip("fixed p3 App source absent from shallow checkout");
		const bin = join(directory, "bin");
		await mkdir(bin);
		const log = join(directory, "calls.jsonl");
		const state = join(directory, "pod.json");
		const secret = "fixture-secret-must-not-appear";
		const grant = join(directory, "grant.pem");
		const token = join(directory, "token");
		const relayKey = join(directory, "relay-key");
		let output = join(directory, "output");
		const beforeSubmit = scenario === "ready-p3-before-submit";
		const forwardLost = scenario.endsWith("-forward-lost");
		const afterSubmit = scenario.startsWith("ready-terminal-p3-");
		const wrongAttempt = scenario === "ready-terminal-p3-wrong-attempt";
		const selector = scenario === "ready-p3-egress-selector";
		const nativeInitial = scenario === "ready-p3-native-egress";
		const named = scenario.startsWith("ready-named-");
		const namedCheckpoint = scenario === "ready-named-checkpoint-only";
		const namedStdio = named && !scenario.includes("companion");
		const claudeStdio = scenario === "ready-named-claude-stdio";
		const egress =
			(install && !fault) ||
			scenario === "ready-p3-egress" ||
			selector ||
			nativeInitial;
		const initial = afterSubmit || scenario.startsWith("ready-p3-");
		const nonFixed = scenario === "ready-p3-nonfixed";
		const ordinaryResume = scenario === "ready-terminal-sdk-resume";
		const wrongSigner = scenario === "ready-p3-wrong-signer";
		const wrongReadyKey = scenario === "ready-p3-wrong-ready-key";
		const wrongContainer = scenario === "ready-p3-wrong-container";
		const swappedRunner = scenario === "ready-p3-swapped-runner";
		const swappedIntent = scenario === "ready-p3-swapped-intent";
		const interruptedIntent = scenario === "ready-p3-intent-interrupted";
		const reentry = scenario === "ready-p3-intent-reentry";
		const checkpointOnly = scenario === "ready-terminal-p3-checkpoint-only";
		const sdk =
			named ||
			scenario.startsWith("ready-terminal-sdk-") ||
			(initial && !nativeInitial);
		const managed = sdk || nativeInitial;
		const nativeDiagnostic = Object.hasOwn(
			nativeModelDiagnosticScenarios,
			scenario,
		);
		const ambiguous = scenario === "ready-terminal-native-diagnostic-ambiguous";
		const forwardSocket = join(directory, "forward.sock");
		const job = {
			...baseJob,
			...(sdk && {
				templateId: "pi",
				driver: "pi",
				transport: "paseo-sdk-pod",
				resourceProfileRef: "pi-sdk-test",
				storageSize: "20Gi",
				storageClassName: "disk",
				modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
				dnsEgress: [{ ip: "192.0.2.2" }],
			}),
			...(nativeInitial && { ...executorJob, codexSessionExecutor: undefined }),
			...(initial && {
				...initialTarget(p3Deadline, selector ? executorDnsEgress : undefined),
				...(nonFixed && { sourceCommit: "d".repeat(40) }),
				kubeconfig: join(directory, "synthetic-cluster"),
			}),
			...(named && {
				kubeconfig: join(directory, "synthetic-cluster"),
				sourceCommit: validationContext.sourceCommit,
				namespace: validationContext.namespace,
				validationContext,
				...(namedStdio
					? {
							...(claudeStdio && { templateId: "claude", driver: "claude" }),
							paseoStdioCandidate: {
								provider: claudeStdio ? "claude" : "pi",
								sourceCommit: validationContext.sourceCommit,
								sha256: "f".repeat(64),
								validUntil: p3Deadline - 1,
							},
						}
					: { templateId: "claude", driver: "claude" }),
			}),
			...(ordinaryResume && { namespace: "agent-infra-preview-p2" }),
			// #5506: a preview measurement loads the render modules from this App source.
			worktree: named ? p3AppSource : repositoryRoot,
			outputDirectory: output,
			grantPrivateKeyFile: grant,
			runtimeServiceTokenFile: token,
			relayKeyFile: relayKey,
			...(scenario === "custom-wait-failed"
				? { podReadyTimeoutSeconds: 2700 }
				: {}),
			...(scenario === "invalid-budget"
				? { podReadyTimeoutSeconds: 2701 }
				: {}),
		};
		const setup =
			reviewed && (await import("./support/p3-reviewed-preflight.mjs"));
		const current =
			reviewed && (await setup.reviewedInstall(t, directory, app, fault));
		// Supply only the writer's original four issuances. Keep the reviewed
		// clock and the child processes' own failure and admission boundaries.
		const trial =
			current &&
			fault !== "bare" &&
			fault !== "batch" &&
			(await import("./support/p3-initial-results.mjs"));
		if (trial) {
			const clock = Date.now;
			const hooks = trial.isolate(directory);
			Date.now = clock;
			t.after(() => hooks.deregister());
			await writeFile(
				join(directory, "scene"),
				JSON.stringify({ issues: trial.trialScope() }),
				{ flag: "wx", mode: 0o600 },
			);
		}
		const preview =
			current ||
			(initial &&
				(await initialPreviewInputs(
					directory,
					install ? { ...job, transport: undefined } : job,
					install ? { codex: "paseo-sdk-pod" } : undefined,
				)));
		const file = join(directory, "job.json");
		if (!initial) {
			const { privateKey } = generateKeyPairSync("ed25519");
			await writeFile(
				grant,
				privateKey.export({ type: "pkcs8", format: "pem" }),
				{ mode: 0o600 },
			);
			await writeFile(token, secret, { mode: 0o600 });
			await writeFile(relayKey, "synthetic-relay-credential-0123456789012345", {
				mode: 0o600,
			});
			await writeFile(file, JSON.stringify(job), { mode: 0o600 });
		}
		await writeFile(
			join(bin, "kubectl"),
			`#!${process.execPath}
const fs=require('node:fs'),args=process.argv.slice(2),scenario=${JSON.stringify(scenario)},secret=${JSON.stringify(secret)};
const log=${JSON.stringify(log)},state=${JSON.stringify(state)};
const sdk=${sdk}, managed=${managed}, path=require('node:path');
const cleanup=${JSON.stringify(cleanup)};
const stage=()=>{
 const root=path.dirname(state);
 return path.join(root,fs.readdirSync(root).find(name=>name.startsWith("preview-template-preflight-")));
};
const nativeDiagnostic=${JSON.stringify(nativeDiagnostic)};
const diagnosticCase=scenario.replace('ready-terminal-native-','');
const journalDiagnostic=['http','missing-diagnostic'].includes(diagnosticCase);
const journalDirectory=nativeDiagnostic?'claude-driver':'pi-driver';
const journalRoot=path.join(fs.realpathSync(path.dirname(state)),journalDirectory);
const model=${JSON.stringify({ modelOptionId: job.modelOptionId, configVersion: job.runtimeConfigVersion, reasoningLevel: job.reasoningLevel, modelId: job.modelId })};
const modelFact={kind:'model',operationRef:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',attemptRef:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',model};
const startedAt='2026-11-11T00:00:00.000Z',finishedAt='2026-11-11T00:00:00.100Z';
const usage={inputTokens:12345,outputTokens:6789};
const unknown={...modelFact,phase:'unknown',startedAt,finishedAt,durationMs:100,failureCode:'recovery_unconfirmed',
 ...(['stream','fact-usage-mismatch'].includes(diagnosticCase)&&{usage})};
const resources={secrets:'Secret',pvc:'PersistentVolumeClaim',
 persistentvolumeclaims:'PersistentVolumeClaim',serviceaccount:'ServiceAccount',serviceaccounts:'ServiceAccount',
 networkpolicy:'NetworkPolicy',networkpolicies:'NetworkPolicy'};
const record=kind=>state+'.'+kind;
fs.appendFileSync(log,JSON.stringify(args)+'\\n');
${current ? p3NamespaceReadbackFor(current.context) : p3NamespaceReadback}
if(args.includes('create')&&args.includes('secret')){
 const mounted=args.find(a=>a.startsWith('--from-file=service-token=')).split('=').slice(2).join('=');
 if(!${initial})fs.writeFileSync(${JSON.stringify(token)},'rotated-test-token');
 if(fs.readFileSync(mounted,'utf8')!==(${initial}?fs.readFileSync(path.join(stage(),'service-token'),'utf8'):secret))process.exit(72);
 console.log(managed?JSON.stringify({kind:'Secret',apiVersion:'v1',data:{}}):'{}');process.exit(0);
}
if(args.includes('apply')){fs.readFileSync(0);process.exit(0);}
if(args.includes('create') && managed){
 const object=JSON.parse(fs.readFileSync(0));
 object.metadata.uid=object.kind==='Pod'?'fixture-pod-uid':'fixture-'+object.kind;
 if(${initial})object.metadata.resourceVersion='create-version';
 if(object.kind==='PersistentVolumeClaim')object.status={phase:'Bound',capacity:{storage:object.spec.resources.requests.storage}};
 if(object.kind==='Pod'){
  object.spec.dnsPolicy="ClusterFirst";
  object.metadata.creationTimestamp='2026-10-30T00:00:00Z';
  object.metadata.annotations={...object.metadata.annotations,'k8s.aliyun.com/eci-instance-id':'eci-fixture'};
 }
 fs.writeFileSync(object.kind==='Pod'?state:record(object.kind),JSON.stringify(object));
 console.log(JSON.stringify(object));process.exit(0);
}
if(args.includes('create')){const pod=JSON.parse(fs.readFileSync(0));pod.metadata.uid='fixture-pod-uid';pod.metadata.creationTimestamp='2026-10-30T00:00:00Z';fs.writeFileSync(state,JSON.stringify(pod));process.exit(0);}
if(args.includes('wait')){if(scenario.startsWith('ready-'))process.exit(0);console.error(secret);process.exit(1);}
if(cleanup && args.includes('--ignore-not-found')){
 const plural=args[args.indexOf('get')+1];
 const object=JSON.parse(fs.readFileSync(plural==='pods'?state:record(resources[plural])));
 const metadata=object.metadata;
 metadata.resourceVersion='observed-'+object.kind;
 if(plural==='pods'){
  const prior=fs.readFileSync(process.env.AGENT_INFRA_PREVIEW_LOG_FILE,'utf8');
  fs.writeFileSync(state+'.before-cleanup',prior);
  if(cleanup==='lost-intent'){
   const root=path.join(stage(),'evidence');
   fs.chmodSync(path.join(root,fs.readdirSync(root).find(name=>name.startsWith('template-run-')),'codex-r1','submit-intent.json'),0o644);
  }
  if(cleanup==='no-version')delete metadata.resourceVersion;
 }
 if(cleanup==='absent' && plural==='secrets')process.exit(0);
 if(cleanup==='wrong-target'){
  if(plural==='secrets')metadata.namespace='other';
  if(plural==='persistentvolumeclaims')metadata.name='other';
  if(plural==='networkpolicies')object.apiVersion='v1';
  if(plural==='serviceaccounts')object.kind='Secret';
 }
 console.log(JSON.stringify(object));process.exit(0);
}
if(cleanup && args.includes('delete')){
 fs.appendFileSync(state+'.deletes',fs.readFileSync(0,'utf8')+'\\n');
 if(cleanup==='lost-delete')process.exit(73);
 process.exit(0);
}
if(args.includes('events')){if(scenario==='ready-events-unavailable'){console.error(secret);process.exit(1);}console.log(JSON.stringify({items:scenario==='ready-events-other-pod'?[{involvedObject:{kind:'Pod',uid:'other-pod'},type:'Normal',reason:'Pulled',message:secret}]:[]}));process.exit(0);}
if(args.includes('get')){
 const requested=args[args.indexOf('get')+1];
 if(managed && requested!=='pod' && requested!=='pods'){
  console.log(fs.readFileSync(record(resources[requested]),'utf8'));process.exit(0);
 }
 if(scenario==='readback-failed'){console.error(secret);process.exit(1);}
 const pod=JSON.parse(fs.readFileSync(state));pod.spec.nodeName='virtual-kubelet-test';pod.status={phase:'Pending',containerStatuses:[{state:{waiting:{reason:scenario==='unsafe-reason'?secret:'ContainerCreating',message:secret}}}]};
 if(scenario.startsWith('ready-'))pod.status={phase:'Running',containerStatuses:[{name:'runtime',imageID:'docker-pullable://runtime@sha256:'+'c'.repeat(64),state:{running:{startedAt:'2026-10-30T00:00:10Z'}}}],conditions:[{type:'Ready',status:'True',lastTransitionTime:'2026-10-30T00:00:12Z'}]};
 if(managed)pod.status.containerStatuses=pod.spec.containers.map(({name,image})=>({name,ready:true,restartCount:0,
   containerID:'containerd://'+name,imageID:image,state:{running:{startedAt:'2026-10-30T00:00:10Z'}}}));
 if(${nativeInitial || namedStdio} && pod.spec.initContainers)pod.status.initContainerStatuses=pod.spec.initContainers.map(({name,image})=>({name,restartCount:0,imageID:image,state:{terminated:{exitCode:0}}}));
 if(${wrongReadyKey})pod.spec.containers[0].env.find(item=>item.name==='AGENT_INFRA_RUNTIME_GRANT_PUBLIC_KEY').value='other-key';
 if(${wrongContainer} && fs.existsSync(state+'.hashed'))pod.status.containerStatuses[0].containerID='containerd://replacement';
 if(diagnosticCase==='diagnostic-pod-drift' && fs.existsSync(state+'.diagnostic-read') && !fs.existsSync(state+'.reported-drift')){
  fs.writeFileSync(state+'.reported-drift','yes');
  pod.metadata.uid='replacement-pod';
 }
 if(scenario==='identity-drift')pod.metadata.labels['agent-infra.validation-owner']='different-owner';
 console.log(JSON.stringify(pod));process.exit(0);
}
if(args.includes('exec')){
 if(args.includes("--input-type=module-typescript"))process.exit(74);
 if(${namedStdio} && args.some(arg=>arg.includes("verifyPaseoP3StdioRelay"))) {
  console.log(JSON.stringify({version:"0.17.4",sha256:"a".repeat(64)}));
  process.exit(0);
 }
 if((sdk||nativeDiagnostic) && args[args.indexOf('-e')+2]==='/var/lib/agent-runtime/'+journalDirectory){
  const index=args.indexOf('-e');
  if(args.includes('unknown-model-diagnostic'))fs.writeFileSync(state+'.diagnostic-read','yes');
  const proof=require('node:child_process').spawnSync(process.execPath,['-e',args[index+1],journalRoot,...args.slice(index+3)]);
  process.stdout.write(proof.stdout);
  process.stderr.write(proof.stderr);
  process.exitCode=proof.status ?? 1;
  return;
 }
 if(args.some(arg=>arg.includes("found[0].facts"))){
  if(scenario==='ready-terminal-model-read'){console.error(secret);process.exit(1);}
  if(nativeDiagnostic){
   const index=args.indexOf('-e');
   const proof=require('node:child_process').spawnSync(process.execPath,
    ['-e',args[index+1].replace("'/var/lib/agent-runtime'",JSON.stringify(journalRoot)),...args.slice(index+2)]);
   process.stdout.write(proof.stdout);
   process.stderr.write(proof.stderr);
   process.exitCode=proof.status??1;
   return;
  }
  console.log('[]');process.exit(0);
 }
 const checked=fs.existsSync(state+'.hashed');
 fs.writeFileSync(state+'.hashed','yes');
 console.log((scenario==='ready-hash-mismatch' && checked ? 'd' : 'c').repeat(64));
 process.exit(0);
}
if(args.includes('port-forward')){
 const port=Number(args.at(-1).split(':')[0]);
 if(scenario==='ready-forward-occupied'){
  setTimeout(()=>process.exit(1), 1000);
  return;
 }
 if(scenario==='ready-forward-interrupted'){
  require('node:net').createServer().listen(port,'127.0.0.1',()=>process.kill(process.pid,'SIGINT'));
  return;
 }
 if(!scenario.startsWith('ready-terminal-')&&!${initial || named}&&!['ready-continues','ready-forward-after-submit','ready-missing-result','ready-p3-before-submit'].includes(scenario)){console.error(secret);process.exit(1);}
 const retry=fs.existsSync(state+'.forwarded');
 fs.writeFileSync(state+'.forwarded','yes');
 let requests=0;
 const runtime=require('node:http').createServer((req,res)=>{
  fs.appendFileSync(log,JSON.stringify([req.method,req.url])+'\\n');
  // Round up the fixture Host clock: HTTP Date truncates milliseconds, but the signed grant does not.
  if((nativeDiagnostic || ${initial || named || ordinaryResume}) && req.url==='/healthz')res.setHeader('Date',new Date(Date.now()+1000).toUTCString());
  if((scenario==='ready-continues'||${forwardLost}) && !retry && ++requests===2)process.exit(1);
  if(req.method==='POST' && scenario==='ready-forward-after-submit')process.exit(1);
  if(req.method==='POST' && scenario.startsWith('ready-terminal-')){
   let body='';req.on('data',chunk=>{body+=chunk;});
   req.on('end',()=>{
    const payload=JSON.parse(body);
    const {businessRequest}=payload;
    const hostSessionRef='fixture-host-ref';
    res.setHeader('content-type','application/json');
    if(${afterSubmit})process.exit(76);
    if(businessRequest){
     if(sdk||nativeDiagnostic){
      const ref='22222222-2222-4222-8222-222222222222';
      const {agentId,conversationId,sessionGeneration,executionId,turnId}=businessRequest;
      const binding={ref,agentId,conversationId,sessionGeneration};
      fs.mkdirSync(path.join(journalRoot,ref),{recursive:true});
      fs.writeFileSync(path.join(journalRoot,'index.json'),JSON.stringify({schemaVersion:1,sessions:[binding]}));
      const proofState={schemaVersion:1,binding:{...binding,conversationId:scenario==='ready-terminal-sdk-session-binding'||diagnosticCase==='diagnostic-session-drift'?secret:conversationId},
       nativeId:nativeDiagnostic?'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb':'paseo:'+ref,messages:[secret],
       turns:[{executionId,turnId:scenario==='ready-terminal-sdk-turn-binding'||diagnosticCase==='diagnostic-turn-drift'?secret:turnId,status:diagnosticCase==='stream'?'unknown':nativeDiagnostic&&!journalDiagnostic?'running':'completed',
        configVersion:${JSON.stringify(job.runtimeConfigVersion)},
        ...nativeDiagnostic&&{operationRef:modelFact.operationRef,attemptRef:modelFact.attemptRef,
         selection:{schemaVersion:1,modelOptionId:model.modelOptionId,reasoningLevel:model.reasoningLevel},
         operationFacts:[{...modelFact,phase:'intent'},{...modelFact,phase:'started',startedAt},unknown]}}]};
      if(nativeDiagnostic){
       const facts=proofState.turns[0].operationFacts;
       if(diagnosticCase==='diagnostic-model-drift')
        proofState.turns[0].operationFacts=facts.map(fact=>({...fact,model:{...model,modelId:secret}}));
       if(diagnosticCase==='diagnostic-fact-drift')facts[2]={...unknown,durationMs:101};
       if(diagnosticCase==='diagnostic-ambiguous')facts.push({...modelFact,operationRef:'22222222-2222-4222-8222-333333333333',phase:'intent'});
       const stage=({transport:'transport',stream:'stream_validation','content-type':'upstream_content_type'})[diagnosticCase]??'upstream_http';
       const diagnostic={stage,sent:true,durationMs:101,
        ...(stage==='upstream_http'&&{statusCode:503,statusClass:diagnosticCase==='diagnostic-inconsistent'?'4xx':'5xx'}),
        ...(['stream','response-usage-mismatch','fact-usage-mismatch'].includes(diagnosticCase)&&{usage}),
        ...(diagnosticCase==='diagnostic-malicious'&&{exception:secret,url:'https://private.fixture/'+secret})};
       const turn=proofState.turns[0];
       if(diagnosticCase==='diagnostic-other-execution')turn.executionId=secret;
       if(diagnosticCase==='diagnostic-wrong-attempt')turn.attemptRef='11111111-1111-4111-8111-111111111111';
       if(diagnosticCase!=='missing-diagnostic')turn.modelResponse={
        state:diagnosticCase==='diagnostic-invalid-state'?'sent':'unknown',endTurn:false,diagnostic,
       };
      }
      fs.writeFileSync(path.join(journalRoot,ref,'state.json'),scenario==='ready-terminal-sdk-read'?secret:JSON.stringify(proofState));
     }
     const status = scenario==='ready-terminal-unknown' ? 'unknown' : scenario==='ready-terminal-failed' ? 'failed' : 'running';
     const operationId = scenario==='ready-terminal-binding' ? secret : businessRequest.executionId;
     if(scenario==='ready-terminal-write'){
      fs.writeFileSync(${JSON.stringify(join(output, "in-flight.json"))},secret,{mode:0o600});
     }
     res.end(JSON.stringify({schemaVersion:4,hostSessionRef,operationId,result:{outcome:'accepted',status}}));
     return;
    }
    if(${ordinaryResume}){
     const saved=JSON.parse(fs.readFileSync(${JSON.stringify(join(output, "in-flight.json"))}));
     if(payload.executionId!==saved.frozen.executionId || payload.hostSessionRef!==saved.accepted.hostSessionRef)process.exit(77);
     if(req.url==='/internal/runtime/v3/authorizations/renew'){
      res.end(JSON.stringify({schemaVersion:3,executionId:payload.executionId,expiresAt:Date.now()+25000}));
      return;
     }
    }
    if(scenario==='ready-terminal-read'||${ordinaryResume}){
     res.statusCode=503;
     res.end(JSON.stringify({code: secret}));
     return;
    }
    const {executionId}=payload;
    const event=(type,payload,cursor)=>({schemaVersion:1,type,payload,cursor,executionId,adapterEventKey:cursor,occurredAt:new Date().toISOString()});
    const events=[];
    if(scenario==='ready-terminal-cancelled') events.push(event('status',{status:'cancelled'},'status'));
    else if(scenario.startsWith('ready-terminal-error-')){
     events.push(event('error',{code:'RUNTIME_EXECUTION_FAILED',message:'Runtime execution failed',retryable:false},'error'));
     if(scenario==='ready-terminal-error-then-failed') events.push(event('completed',{status:'failed'},'failed'));
    }
    else if(nativeDiagnostic&&!journalDiagnostic){
     if(diagnosticCase==='stream'){
      events.push({...event('operation',{...modelFact,phase:'intent'},'model-intent'),schemaVersion:2});
      events.push({...event('operation',{...modelFact,phase:'started',startedAt},'model-started'),schemaVersion:2});
     }
     const observed={...unknown,
      ...(diagnosticCase==='fact-usage-mismatch'&&{usage:{...usage,inputTokens:12346}}),
      ...(diagnosticCase==='replay-child-fact'&&{parentOperationRef:'fixture-parent'})};
     events.push({...event('operation',observed,'model'),schemaVersion:2});
     if(diagnosticCase==='replay-conflicting-terminal')
      events.push({...event('operation',{...modelFact,phase:'completed',startedAt,finishedAt,durationMs:100},'conflicting-model'),schemaVersion:2});
     if(diagnosticCase==='stream')events.push(event('status',{status:'unknown'},'terminal'));
    }
    else if(scenario!=='ready-terminal-failed'){
     events.push(event('text',{delta:scenario==='ready-terminal-reply'?secret:'READY'},'text'));
     events.push(event('completed',{status:'completed'},'completed'));
     const phase=scenario==='ready-terminal-model-failed'?'failed':scenario==='ready-terminal-model-unknown'?'unknown':null;
     if(scenario==='ready-terminal-sdk-session-binding') events.push({...event('operation',{kind:'model',phase:'completed',
      operationRef:'fixture-operation',attemptRef:'fixture-attempt',model:${JSON.stringify({ modelOptionId: job.modelOptionId, configVersion: job.runtimeConfigVersion, reasoningLevel: job.reasoningLevel, modelId: job.modelId })}},'model'),schemaVersion:2});
     if(phase) events.push({...event('operation',{kind:'model',phase,operationRef:'fixture-operation',attemptRef:'fixture-attempt',
      model:{modelOptionId:${JSON.stringify(job.modelOptionId)},configVersion:${JSON.stringify(job.runtimeConfigVersion)},reasoningLevel:${JSON.stringify(job.reasoningLevel)},modelId:${JSON.stringify(job.modelId)}},
      failureCode:'request_rejected'},'model'),schemaVersion:2});
    }
    const boundHostSessionRef=scenario==='ready-terminal-replay'?secret:hostSessionRef;
    res.end(JSON.stringify({schemaVersion:4,hostSessionRef:boundHostSessionRef,executionId,events}));
   });
   return;
  }
  res.writeHead(req.method==='POST'?503:200,{'content-type':'application/json'});
  res.end('{}');
 });
 const announce=()=>console.log('Forwarding from 127.0.0.1:'+port+' -> 3003');
 if(nativeDiagnostic){
  process.once('SIGTERM',()=>{runtime.close();runtime.closeAllConnections();});
  const listen=()=>runtime.listen(${JSON.stringify(forwardSocket)},announce);
  // Exercise slow startup across multiple readiness polls without using a timer to decide readiness.
  if(diagnosticCase==='diagnostic-ambiguous')setTimeout(listen,500);
  else listen();
 }else runtime.listen(port,'127.0.0.1',announce);
}

`,
			{ mode: 0o700 },
		);
		const occupied = scenario === "ready-forward-occupied";
		const interrupted = scenario === "ready-forward-interrupted";
		let foreignRequests = 0;
		let port;
		let forward;
		if (
			occupied ||
			interrupted ||
			initial ||
			named ||
			Object.hasOwn(terminalDiagnostics, scenario) ||
			[
				"ready-continues",
				"ready-forward-after-submit",
				"ready-missing-result",
			].includes(scenario)
		) {
			const listener = occupied
				? createHttpServer((_req, res) => {
						foreignRequests++;
						res.end("{}");
					})
				: createServer();
			port = await listenOnFixtureForwardPort(listener);
			if (occupied) {
				t.after(() => {
					listener.close();
					listener.closeAllConnections();
				});
			} else if (nativeDiagnostic) {
				// Keep ownership from port selection through the runner's final request.
				// kubectl announces readiness only once its private HTTP endpoint is listening.
				forward = listener;
				t.after(() => {
					if (listener.listening) listener.close();
				});
				listener.on("connection", (client) => {
					const runtime = createConnection(forwardSocket);
					client.on("error", () => runtime.destroy());
					runtime.on("error", () => client.destroy());
					client.pipe(runtime).pipe(client);
				});
			} else {
				listener.close();
				await once(listener, "close");
			}
		}
		// Compete for the port before kubectl starts, while the real runner checks the Pod.
		if (ambiguous) {
			const competitor = createServer();
			t.after(() => {
				if (competitor.listening) competitor.close();
			});
			competitor.listen(port, "127.0.0.1");
			await assert.rejects(once(competitor, "listening"), {
				code: "EADDRINUSE",
			});
		}
		const previewFailures = {
			"ready-named-stdio": [
				"runtime-submit",
				"PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE",
			],
			"ready-named-companion": [
				"runtime-submit",
				"PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE",
			],
			"ready-named-claude-stdio": [
				"runtime-submit",
				"PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE",
			],
			"ready-named-stdio-forward-lost": ["port-forward", "CONNECTION_ERROR"],
			"ready-named-companion-forward-lost": [
				"port-forward",
				"CONNECTION_ERROR",
			],
			"ready-named-checkpoint-only": [
				"runtime-submit",
				"PREFLIGHT_NETWORK_DRIFT",
			],
			"ready-p3-wrong-signer": ["input-preparation", "PREFLIGHT_NETWORK_DRIFT"],
			"ready-p3-wrong-ready-key": ["pod-startup", "PREFLIGHT_NETWORK_DRIFT"],
			"ready-p3-wrong-container": ["pod-startup", "PREFLIGHT_NETWORK_DRIFT"],
			"ready-p3-swapped-runner": ["pod-startup", "PREFLIGHT_NETWORK_DRIFT"],
			"ready-p3-swapped-intent": ["runtime-submit", "PREFLIGHT_NETWORK_DRIFT"],
			"ready-p3-intent-interrupted": ["unknown", "ABORTED"],
			"ready-p3-intent-reentry": ["runtime-submit", "ALREADY_EXISTS"],
			"ready-p3-before-submit": ["runtime-submit", "UNKNOWN"],
			"ready-p3-forward-lost": ["port-forward", "CONNECTION_ERROR"],
			"ready-p3-reviewed-outer": ["input-preparation", "UNKNOWN"],
			"ready-p3-reviewed-create": ["pod-startup", "UNKNOWN"],
			"ready-p3-reviewed-runner-lost": ["input-preparation", "UNKNOWN"],
			"ready-p3-reviewed-intent": ["runtime-submit", "UNKNOWN"],
			"ready-p3-reviewed": [
				"runtime-submit",
				"PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE",
			],
			"ready-p3-install-v4": [
				"runtime-submit",
				"PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE",
			],
			"ready-p3-egress": [
				"runtime-submit",
				"PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE",
			],
			"ready-p3-native-egress": [
				"runtime-submit",
				"PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE",
			],
			"ready-p3-egress-selector": [
				"runtime-submit",
				"PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE",
			],
			"ready-continues": [
				"runtime-submit",
				"TEMPLATE_REAL_MODEL_PREFLIGHT_REJECTED",
			],
			"ready-forward-after-submit": ["runtime-submit", "CONNECTION_ERROR"],
			"ready-missing-result": [
				"terminal-evidence",
				"TEMPLATE_PREFLIGHT_EVIDENCE_READ_FAILED",
			],
			"ready-invalid-diagnostic": ["unknown", "CHILD_EXIT"],
			"ready-runner-signal": ["unknown", "ABORTED"],
			"ready-wrong-runner-uid": ["pod-startup", "PREFLIGHT_POD_IDENTITY_DRIFT"],
			"ready-forward-interrupted": ["port-forward", "PORT_FORWARD_FAILED"],
		};
		const diagnostic =
			cleanup === "forward-lost"
				? ["port-forward", "CONNECTION_ERROR"]
				: ["no-version", "wrong-target", "lost-delete"].includes(cleanup)
					? ["cleanup", "PREFLIGHT_CLEANUP_FAILED"]
					: afterSubmit
						? ["runtime-submit", "PREFLIGHT_NETWORK_DRIFT"]
						: Object.hasOwn(terminalDiagnostics, scenario)
							? ["terminal-evidence", terminalDiagnostics[scenario]]
							: previewFailures[cleanup ? "ready-p3-install-v4" : scenario];
		const controlledRunner = [
			"ready-missing-result",
			"ready-invalid-diagnostic",
			"ready-runner-signal",
			"ready-wrong-runner-uid",
		].includes(scenario);
		const exhaustBudget =
			scenario === "ready-terminal-native-diagnostic-budget";
		const preload = join(directory, "runner-fixture.mjs");
		if (initial || named || ordinaryResume) {
			// Expire at durable intent, or start from a synthetic historical
			// acceptance. A checkpoint alone cannot select even a read session.
			const boundary = join(directory, "received");
			await writeFile(
				preload,
				`
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
if(process.argv[1]?.endsWith("/template-model-preflight.mjs"))
 fs.appendFileSync(${JSON.stringify(join(directory, "measurement-starts"))},"1");
const runner=process.argv[1]?.endsWith("/template-model-preflight-runner.mts");
if(${Boolean(install || cleanup)}) {
 const send=globalThis.fetch;
 globalThis.fetch=(url,options)=>{
  const target=new URL(url);
  const allowed=target.origin==="http://127.0.0.1:${port}" && target.pathname==="/healthz" && !options?.body && !options?.headers && !options?.method;
  fs.appendFileSync(${JSON.stringify(join(directory, "requests"))},allowed?"health\\n":"unexpected\\n");
  if(!allowed)throw Error("unexpected preflight request");
  return send(url,options);
 };
}
const boundary=runner && ${beforeSubmit} ? JSON.parse(fs.readFileSync(process.argv[2])).outputDirectory+"/submit-intent.json" : ${JSON.stringify(boundary)};
if(${reviewed}){
 const support=await import(${JSON.stringify(new URL("./support/p3-reviewed-preflight.mjs", import.meta.url).href)});
 if(runner||process.argv[1]?.endsWith("/template-model-preflight.mjs"))
  support.reviewedTransport(${JSON.stringify(directory)},runner?"runner":"outer",${JSON.stringify(fault)});
 else Date.now=()=>${current?.now ?? 0};
}
else if(${initial || named}) Date.now=()=>fs.existsSync(boundary) ? ${p3Deadline} : ${p3Deadline - 10000};
if(runner){
 fs.appendFileSync(${JSON.stringify(join(directory, "runner-starts"))},"1");
 if(${initial || named} && Object.hasOwn(JSON.parse(fs.readFileSync(process.argv[2])), "relayKeyFile")) process.exit(81);
 if(${swappedRunner}){
  const job=JSON.parse(fs.readFileSync(process.argv[2]));
  fs.writeFileSync(process.argv[2],JSON.stringify({...job,configurationRevision:"different"}));
 }
 if(${swappedIntent || interruptedIntent}){
  const write=fs.promises.writeFile;
  fs.promises.writeFile=async(file,bytes,...args)=>{
   await write(file,bytes,...args);
   if(!file.endsWith("/submit-intent.json"))return;
   if(${interruptedIntent})process.kill(process.pid,"SIGTERM");
   else{
    const intent=JSON.parse(bytes);
    intent.initialMeasurement.measureId=randomUUID();
    fs.writeFileSync(file,JSON.stringify(intent)+"\\n");
   }
  };
  (await import("node:module")).syncBuiltinESMExports();
 }
}
if(${afterSubmit || reentry || ordinaryResume || namedCheckpoint} && runner){
 const job=JSON.parse(fs.readFileSync(process.argv[2]));
 const executionId="template-validation-"+(job.initialMeasurement?.measureId ?? randomUUID());
 const frozen={
  requestId:randomUUID(), traceId:randomUUID(), principal:{kind:"application",id:"original"},
  executionSource:"eval",channelId:"isolated-template-validation",agentId:job.agentId,conversationId:job.containerName,
  executionId,turnId:randomUUID(),sessionGeneration:1,hostSessionRef:null,
  operation:{kind:"execution",id:executionId,deliveryFence:1,executionDeliveryFence:1},
  keyBinding:{purpose:"agent-default",subjectId:job.agentId,ciphertextRef:"fixture",version:1},
 };
 const original={sourceCommit:job.sourceCommit,imageDigest:job.imageDigest,frozen,authorizationRecordId:randomUUID(),submittedAt:Date.now()};
 const accepted={schemaVersion:4,hostSessionRef:"fixture-host-ref",operationId:executionId,result:{outcome:"accepted",status:"running"}};
 if(${scenario === "ready-terminal-p3-completed"}) accepted.result.status="completed";
 if(${scenario === "ready-terminal-p3-wrong-session"}) accepted.hostSessionRef="other-host";
 if(${scenario === "ready-terminal-p3-wrong-operation"}) accepted.operationId="another-operation";
 if(${ordinaryResume || namedCheckpoint}){
  fs.writeFileSync(job.outputDirectory+"/in-flight.json",JSON.stringify({...original,accepted})+"\\n",{mode:0o600,flag:"wx"});
 }else{
 const {runtimeRequestDigestV4}=await import(${JSON.stringify(new URL("../packages/contracts/src/runtime/index.ts", import.meta.url).href)});
 const hash=value=>createHash("sha256").update(value).digest("hex");
 const requestDigest=await runtimeRequestDigestV4({
  schemaVersion:4,...frozen,
  input:{text:"Reply with the single word ${templatePreflightExpectedReply}. Do not use tools.",attachments:[]},
  selection:{schemaVersion:1,modelOptionId:job.modelOptionId,reasoningLevel:job.reasoningLevel},
  grant:{schemaVersion:4,format:"runtime-execution-jws",token:"unsigned.unsigned.unsigned"},
 });
 const intent=JSON.stringify({...original,configurationRevision:job.configurationRevision,namespace:job.namespace,
  podUid:job.initialPodUid,grantId:randomUUID(),requestDigest,initialRelay:${wrongAttempt}?{...job.initialRelay,attempt:"2"}:job.initialRelay,
  initialMeasurement:job.initialMeasurement,templateId:job.templateId,containerSha256:hash(job.initialContainerId),
  networkPolicyUidSha256:job.networkPolicyUidSha256,networkPolicySpecSha256:job.networkPolicySpecSha256})+"\\n";
 const checkpoint=${scenario === "ready-terminal-p3-malformed"} ? "{" : JSON.stringify({...original,accepted,intentSha256:hash(intent)})+"\\n";
 if(!${checkpointOnly}) fs.writeFileSync(job.outputDirectory+"/submit-intent.json",intent,{mode:0o600,flag:"wx"});
 if(!${reentry}) fs.writeFileSync(job.outputDirectory+"/in-flight.json",checkpoint,{mode:0o600,flag:"wx"});
 fs.writeFileSync(${JSON.stringify(join(directory, "original-digests"))},JSON.stringify([hash(intent),hash(checkpoint)]));
 const originalRead=fs.promises.readFile;
 fs.promises.readFile=async(file,...args)=>{
  if(file===job.outputDirectory+"/in-flight.json")fs.writeFileSync(${JSON.stringify(boundary)},"read");
  return originalRead(file,...args);
 };
 (await import("node:module")).syncBuiltinESMExports();
 }
}
`,
			);
		}
		if (exhaustBudget)
			await writeFile(
				preload,
				`
import childProcess from "node:child_process";
import { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
if (process.argv[1]?.endsWith("/template-model-preflight-runner.mts")) {
 const exec = childProcess.execFileSync;
 const now = Date.now;
 childProcess.execFileSync = (file, args, options) => {
  const result = exec(file, args, options);
  if (file === "kubectl" && args.includes("unknown-model-diagnostic")) {
   if (!(options.timeout > 0 && options.timeout <= 120_000)) throw new Error("fixture budget assertion");
   Date.now = () => now() + 120_000;
   writeFileSync(${JSON.stringify(join(directory, "budget-exhausted"))}, "yes");
  }
  return result;
 };
 syncBuiltinESMExports();
}
`,
			);
		if (controlledRunner)
			await writeFile(
				preload,
				`
import { writeSync } from "node:fs";
if (process.argv[1]?.endsWith("/template-model-preflight-runner.mts")) {
 const scenario = ${JSON.stringify(scenario)};
 if (!process.argv.includes("--preview-diagnostics")) process.exit(90);
 if (scenario === "ready-invalid-diagnostic" || scenario === "ready-runner-signal") {
  const line = "TEMPLATE_PREFLIGHT_FAILED stage=runtime-submit code=CONNECTION_ERROR\\n";
  writeSync(1, ${JSON.stringify(secret)});
  writeSync(2, ${JSON.stringify(directory)});
  writeSync(4, line + (scenario === "ready-invalid-diagnostic" ? ${JSON.stringify(secret)}.repeat(100) : ""));
  if (scenario === "ready-runner-signal") process.kill(process.pid, "SIGTERM");
  else process.exit(1);
 } else {
  process.on("message", () => process.exit(0));
  process.send({ podUid: scenario === "ready-wrong-runner-uid" ? "different-uid" : "fixture-pod-uid" });
 }
 await new Promise(() => {});
}
`,
			);
		let result;
		let writerLog;
		let batchKey;
		if (preview) {
			if (!reviewed) t.mock.method(Date, "now", () => p3Deadline - 10000);
			let stage;
			const logFile = join(directory, cleanup ? "command.log" : "preview.log");
			const handle = await open(logFile, "ax", 0o600);
			try {
				const measure = (input) =>
					measurePreviewTemplatePreflight({
						...input,
						log: handle.fd,
						assertMaterialsCurrent(file) {
							assert.equal(stage, undefined);
							const stages = readdirSync(directory).filter((name) =>
								name.startsWith("preview-template-preflight-"),
							);
							assert.equal(stages.length, 1);
							stage = join(directory, stages[0]);
							const signer = join(stage, "grant.pem");
							batchKey = createHash("sha256")
								.update(
									createPublicKey(readFileSync(signer)).export({
										type: "spki",
										format: "pem",
									}),
								)
								.digest("hex");
							if (wrongSigner)
								writeFileSync(
									signer,
									generateKeyPairSync("ed25519").privateKey.export({
										type: "pkcs8",
										format: "pem",
									}),
								);
							if (trial) {
								const root = join(input.slot.laneRoot, ".secrets/p3");
								assert.equal(file, join(root, "material/relay-key"));
								const keySha256 = createHash("sha256")
									.update(readInitialTrialMaterial(root).readKey())
									.digest("hex");
								assert.equal(keySha256, trial.trialKeySha256);
								return { keySha256 };
							}
						},
						env: {
							...p3Run,
							...input.env,
							...(reviewed && {
								GH_TOKEN: "synthetic-not-for-child",
								GITHUB_TOKEN: "synthetic-not-for-child",
							}),
							GITHUB_WORKSPACE: repositoryRoot,
							AGENT_INFRA_SOURCE_WORKTREE: source,
							PATH: `${bin}:${process.env.PATH}`,
							AGENT_INFRA_PREFLIGHT_PORT: String(port),
							...(cleanup && { AGENT_INFRA_PREVIEW_LOG_FILE: logFile }),
							NODE_OPTIONS: `--import=${preload}`,
						},
					});
				await assert.rejects(
					current ? current.apply(measure) : measure(preview),
					nonFixed || beforeFork
						? /PREVIEW_INITIAL_NETWORK_INVALID/
						: /PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/,
				);
			} finally {
				await handle.close();
			}
			writerLog = await readFile(logFile, "utf8");
			if (current) {
				assert.deepEqual(current.phases, ["pending", "bootstrap", "model"]);
				assert.equal(current.requests.length, 21);
				const roles = Array(
					fault === "bare" ? 2 : fault === "batch" ? 3 : 4,
				).fill("writer");
				if (!beforeFork) roles.push("outer");
				if (!beforeFork && !beforeRunner) roles.push("runner");
				setup.checkReads(directory, roles);
				if (beforeFork) {
					assert.equal(stage, undefined);
					assert.equal(writerLog, "");
					const jobs = readdirSync(directory).filter((name) =>
						name.startsWith("preview-template-preflight-"),
					);
					assert.equal(jobs.length, fault === "activation" ? 1 : 0);
					if (jobs.length)
						assert(
							!readdirSync(join(directory, jobs[0])).some((name) =>
								/-r\d+\.json$/.test(name),
							),
						);
					for (const name of [
						"measurement-starts",
						"runner-starts",
						"requests",
						"calls.jsonl",
					])
						await assert.rejects(stat(join(directory, name)), {
							code: "ENOENT",
						});
					return;
				}
			}
			if (nonFixed) {
				assert.equal(stage, undefined);
				assert.equal(writerLog, "");
				assert(
					!readdirSync(directory).some((name) =>
						name.startsWith("preview-template-preflight-"),
					),
				);
				for (const path of [
					join(directory, "measurement-starts"),
					join(directory, "runner-starts"),
					log,
				])
					await assert.rejects(stat(path), { code: "ENOENT" });
				return;
			}
			const files = await readdir(stage);
			assert.deepEqual(
				files.filter((file) => file.endsWith(".job.json")).sort(),
				[
					"claude.job.json",
					"codex.job.json",
					"opencode.job.json",
					"pi.job.json",
				],
			);
			assert.deepEqual(
				files.filter((file) => /-r\d+\.json$/.test(file)),
				["codex-r1.json"],
			);
			for (const name of ["grant.pem", "service-token"])
				await assert.rejects(stat(join(stage, name)), { code: "ENOENT" });
			const measurementStarts = join(directory, "measurement-starts");
			assert.equal(await readFile(measurementStarts, "utf8"), "1");
			assert.equal(writerLog.match(/model preflight /g)?.length, 1);
			const run = JSON.parse(
				await readFile(join(stage, "codex-r1.json"), "utf8"),
			);
			assert.equal(run.templateId, "codex");
			assert.equal(run.transport, nativeInitial ? undefined : "paseo-sdk-pod");
			assert.equal(run.codexSessionExecutor, undefined);
			assert.equal(
				run.imagePullSecret,
				reviewed ? "registry-reader" : "fixture-pull",
			);
			assert.equal(run.sourceCommit, job.sourceCommit);
			if (current) {
				assert.equal(run.initialRelay.reviewId, current.window.reviewId);
				assert.equal(run.initialRelay.deadline, current.window.deadline);
			}
			if (install) {
				assert.equal(run.worktree, app);
				const originals = JSON.parse(
					await readFile(join(stage, "jobs.json"), "utf8"),
				).jobs;
				assert.deepEqual(
					originals.map((path) => {
						const row = JSON.parse(readFileSync(path));
						assert.equal(row.sourceCommit, p3Application);
						assert.equal(row.worktree, app);
						assert.equal(row.imagePullSecret, run.imagePullSecret);
						assert.equal(row.grantPrivateKeyFile, run.grantPrivateKeyFile);
						return [row.templateId, row.driver, row.protocol, row.transport];
					}),
					[
						["codex", "codex", "openai-responses-v1", "paseo-sdk-pod"],
						["claude", "claude", "anthropic-messages-v1", undefined],
						["opencode", "acp", "anthropic-messages-v1", undefined],
						["pi", "pi", "anthropic-messages-v1", undefined],
					],
				);
				if (beforeForward)
					await assert.rejects(stat(join(directory, "requests")), {
						code: "ENOENT",
					});
				else
					assert.match(
						await readFile(join(directory, "requests"), "utf8"),
						/^(health\n)+$/,
					);
			}
			if (cleanup) {
				assert.equal(run.worktree, source);
				assert.match(
					await readFile(join(directory, "requests"), "utf8"),
					/^(health\n)+$/,
				);
			}
			output = run.outputDirectory;
			const starts = join(directory, "runner-starts");
			if (wrongSigner || wrongReadyKey || beforeRunner)
				await assert.rejects(stat(starts), { code: "ENOENT" });
			else assert.equal(await readFile(starts, "utf8"), "1");
			assert.doesNotMatch(
				writerLog,
				/fixture-secret|synthetic-relay|192\.0\.2|relay\.example|passed|attempt 2/,
			);
			assert.match(
				writerLog,
				new RegExp(
					`^model preflight codex attempt 1 run=${current?.runId ?? p3Run.GITHUB_RUN_ID}/1 measure=[a-f0-9-]{36}\n`,
				),
			);
		} else {
			result = await promisify(execFile)(
				process.execPath,
				[script, file, ...(diagnostic ? ["--preview-diagnostics"] : [])],
				{
					encoding: "utf8",
					timeout: 20_000,
					env: {
						...process.env,
						PATH: `${bin}:${process.env.PATH}`,
						...(port === undefined
							? {}
							: { AGENT_INFRA_PREFLIGHT_PORT: String(port) }),
						...(named || ordinaryResume || controlledRunner || exhaustBudget
							? { NODE_OPTIONS: `--import=${preload}` }
							: {}),
					},
				},
			).catch((error) => error);
			assert.equal(result.code, 1);
			if (exhaustBudget) await stat(join(directory, "budget-exhausted"));
			assert.equal(`${result.stdout}${result.stderr}`.includes(secret), false);
		}
		if (occupied) {
			assert.equal(
				foreignRequests,
				0,
				"the unrelated listener received a request",
			);
			const health = await fetch(`http://127.0.0.1:${port}/healthz`, {
				signal: AbortSignal.timeout(1_000),
			});
			assert.equal(health.status, 200);
			await health.body.cancel();
		}
		if (diagnostic) {
			if (!initial) assert.equal(result.stdout, "");
			assert.equal(
				initial ? writerLog.split("\n").slice(-2).join("\n") : result.stderr,
				`TEMPLATE_PREFLIGHT_FAILED stage=${diagnostic[0]} code=${diagnostic[1]}\n`,
			);
			await assert.rejects(
				stat(join(output, "template-model-validation.receipt.json")),
				{ code: "ENOENT" },
			);
		}
		if (occupied || interrupted) {
			if (!diagnostic) assert.equal(result.stderr, "PORT_FORWARD_FAILED\n");
			await assert.rejects(stat(join(output, "submit-intent.json")), {
				code: "ENOENT",
			});
		}
		if (forward) {
			await assert.rejects(stat(forwardSocket), { code: "ENOENT" });
			forward.close();
			await once(forward, "close");
		}
		if (port !== undefined && !occupied) {
			const probe = createServer();
			probe.listen(port, "127.0.0.1");
			await once(probe, "listening");
			probe.close();
			await once(probe, "close");
		}
		if (scenario === "invalid-budget") {
			await assert.rejects(readFile(log), { code: "ENOENT" });
			assert.match(result.stderr, /POD_READY_TIMEOUT_INVALID/u);
			return;
		}
		if (beforeRunner) {
			assert.equal(
				writerLog.split("\n")[1],
				"initial-model-egress unavailable",
			);
			await assert.rejects(stat(join(output, "submit-intent.json")), {
				code: "ENOENT",
			});
			if (fault === "outer")
				await assert.rejects(stat(log), { code: "ENOENT" });
			else {
				const calls = (await readFile(log, "utf8"))
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
				assert(calls.at(-1).includes("--dry-run=client"));
				assert(
					calls.every(
						(args) => args.includes("get") || args.includes("--dry-run=client"),
					),
				);
			}
			return;
		}
		const calls = (await readFile(log, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		if (wrongSigner) {
			assert.equal(
				writerLog.split("\n")[1],
				"initial-model-egress unavailable",
			);
			assert.equal(calls.length, 2);
			assert(
				calls.every(
					(args) => args.includes("get") && args.includes("namespace"),
				),
			);
			return;
		}
		if (nativeDiagnostic) {
			if (ambiguous) {
				assert.deepEqual(
					calls.filter(([method]) => method === "GET" || method === "POST"),
					[
						["GET", "/healthz"],
						["GET", "/healthz"],
						["POST", "/internal/runtime/v4/turns"],
						["GET", "/healthz"],
						["POST", "/internal/runtime/v4/events/read"],
					],
				);
			}
			const diagnosticReads = calls.filter((args) =>
				args.includes("unknown-model-diagnostic"),
			);
			assert.equal(diagnosticReads.length, 1);
			assert.ok(diagnosticReads[0].includes("runtime"));
			assert.ok(
				diagnosticReads[0].includes("/var/lib/agent-runtime/claude-driver"),
			);
			assert.equal(
				calls.filter(
					([method, path]) =>
						method === "POST" && path === "/internal/runtime/v4/events/read",
				).length,
				1,
			);
		}
		const mounted = calls
			.flat()
			.find((arg) => arg.startsWith("--from-file=service-token="))
			.slice("--from-file=service-token=".length);
		assert.equal(mounted.startsWith(output + "/"), false);
		await assert.rejects(lstat(mounted), { code: "ENOENT" });
		const wait = calls.find((args) => args.includes("wait"));
		assert.equal(
			wait.at(-1),
			scenario === "custom-wait-failed" ? "--timeout=2700s" : "--timeout=900s",
		);
		const pod = JSON.parse(await readFile(state, "utf8"));
		const deleted = calls
			.filter((args) => args.includes("delete"))
			.map((args) =>
				args.slice(args.indexOf("delete") + 1, args.indexOf("delete") + 3),
			);
		if (cleanup) {
			await verifyInitialCleanup({
				cleanup,
				writerLog,
				state,
				output,
				pod,
				calls,
				deleted,
			});
			return;
		}
		if (managed) {
			assert.deepEqual(
				deleted,
				[
					"pods",
					"secrets",
					"persistentvolumeclaims",
					"networkpolicies",
					"serviceaccounts",
				].map((kind) => {
					const api =
						kind === "networkpolicies" ? "/apis/networking.k8s.io" : "/api";
					return [
						"--raw",
						`${api}/v1/namespaces/${job.namespace}/${kind}/${pod.metadata.name}`,
					];
				}),
			);
		} else {
			assert.deepEqual(deleted, [
				["pod", pod.metadata.name],
				["secret", pod.metadata.name],
			]);
		}
		const receiptFile = join(output, "pod-readiness-failure.json");
		if (scenario.startsWith("ready-")) {
			const ordered = calls.flatMap((args) => {
				if (args.includes("exec")) {
					if (
						namedStdio &&
						args.some((arg) => arg.includes("verifyPaseoP3StdioRelay"))
					) {
						assert(args.includes(pod.spec.containers[1].name));
						return ["stdio"];
					}
					assert(args.includes("runtime") && args.includes(pod.metadata.name));
					return ["hash"];
				}
				if (args.includes("port-forward")) {
					assert(args.includes(`pod/${pod.metadata.name}`));
					assert.equal(args[args.indexOf("--address") + 1], "127.0.0.1");
					return ["forward"];
				}
				if (args[0] === "GET" || args[0] === "POST") return [args[0]];
				return [];
			});
			if (initial) {
				const intent = join(output, "submit-intent.json");
				const checkpoint = join(output, "in-flight.json");
				assert.equal(pod.spec.containers[0].command, undefined);
				assert.equal(pod.spec.containers[0].args, undefined);
				assert(
					!calls
						.flat()
						.some((arg) => arg.startsWith("--from-file=model-credential=")),
				);
				const stoppedEarly =
					wrongReadyKey ||
					wrongContainer ||
					swappedRunner ||
					fault === "runner-lost";
				assert.deepEqual(
					calls.filter(([method]) => method === "POST"),
					[],
				);
				assert(!calls.some((args) => args.includes("preview-binding")));
				assert.equal(
					ordered.filter((op) => op === "forward").length,
					stoppedEarly || afterSubmit ? 0 : 1,
				);
				if (stoppedEarly || afterSubmit) assert(!ordered.includes("GET"));
				if (forwardLost)
					assert.deepEqual(ordered.slice(-3), ["forward", "GET", "GET"]);
				if (stoppedEarly || checkpointOnly || forwardLost || fault === "intent")
					await assert.rejects(stat(intent), { code: "ENOENT" });
				else await stat(intent);
				if (!afterSubmit)
					await assert.rejects(stat(checkpoint), { code: "ENOENT" });
				if (afterSubmit || reentry) {
					// The original operation stays private and byte-identical. A checkpoint
					// alone must not be consumed, even when it claims success.
					const [originalIntent, originalCheckpoint] = JSON.parse(
						await readFile(join(directory, "original-digests"), "utf8"),
					);
					const digest = async (file) =>
						createHash("sha256")
							.update(await readFile(file))
							.digest("hex");
					if (!checkpointOnly)
						assert.equal(await digest(intent), originalIntent);
					if (!reentry)
						assert.equal(await digest(checkpoint), originalCheckpoint);
					await assert.rejects(stat(join(directory, "received")), {
						code: "ENOENT",
					});
				}
				await assert.rejects(
					stat(join(output, "initial-model-egress.receipt.json")),
					{ code: "ENOENT" },
				);
				assert.equal(
					calls.filter((args) =>
						args.includes("--input-type=module-typescript"),
					).length,
					0,
				);
				const lines = writerLog.split("\n");
				if (afterSubmit) {
					// These seven cases have a checkpoint but no verifiable local
					// result. Its diagnostic precedes the independent intent read.
					const execution =
						"template-validation-" + lines[0].split("measure=")[1];
					const digest = createHash("sha256").update(execution).digest("hex");
					assert.equal(lines.length, 5);
					assert.equal(
						lines[1],
						`initial-local executionSha256=${digest} unavailable`,
					);
					assert(lines[2].startsWith("initial-model-egress "));
					assert.equal(
						lines[3],
						"TEMPLATE_PREFLIGHT_FAILED stage=runtime-submit code=PREFLIGHT_NETWORK_DRIFT",
					);
					assert.equal(lines[4], "");
				}
				const line = lines[afterSubmit ? 2 : 1];
				if (
					stoppedEarly ||
					wrongAttempt ||
					checkpointOnly ||
					swappedIntent ||
					fault === "intent" ||
					forwardLost
				) {
					assert.equal(line, "initial-model-egress unavailable");
				} else {
					const record = JSON.parse(line.slice("initial-model-egress ".length));
					assert.equal(record.submitted, "unknown");
					assert.equal(
						record.scope.runId,
						current?.runId ?? p3Run.GITHUB_RUN_ID,
					);
					assert.equal(record.scope.attempt, "1");
					assert.equal(record.scope.measureId, lines[0].split("measure=")[1]);
					assert.equal(record.scope.grantPublicKeySha256, batchKey);
					assert.equal(
						record.scope.executionSha256,
						createHash("sha256")
							.update("template-validation-" + record.scope.measureId)
							.digest("hex"),
					);
					if (install) {
						assert.deepEqual(record.cleanup.states, {
							Pod: "deleted",
							NetworkPolicy: "deleted",
							Secret: "deleted",
							ServiceAccount: "deleted",
							PersistentVolumeClaim: "deleted",
						});
						assert.equal(
							record.cleanup.sha256,
							createHash("sha256")
								.update(
									await readFile(
										join(output, "owned-resource-identities.json"),
									),
								)
								.digest("hex"),
						);
					}
					assert.equal(
						record.scope.intentSha256,
						createHash("sha256")
							.update(await readFile(intent))
							.digest("hex"),
					);
				}
				if (egress) {
					const original = JSON.parse(await readFile(intent, "utf8"));
					assert.equal(
						original.frozen.executionId,
						original.frozen.operation.id,
					);
					assert.equal(original.frozen.keyBinding.purpose, "agent-default");
					assert.equal(original.frozen.executionSource, "eval");
					assert.equal(original.frozen.principal.kind, "application");
					assert.equal(
						original.frozen.channelId,
						"isolated-template-validation",
					);
					assert.equal(
						original.frozen.keyBinding.subjectId,
						original.frozen.agentId,
					);
					assert.match(original.requestDigest, /^[a-f0-9]{64}$/);
					assert.equal(
						calls.filter(
							(args) => args.includes("get") && args.includes("networkpolicy"),
						).length,
						2,
					);
				}
			} else if (named) {
				for (const path of ["runner-starts", "measurement-starts"])
					assert.equal(await readFile(join(directory, path), "utf8"), "1");
				assert.equal(
					ordered.filter((op) => op === "forward").length,
					namedCheckpoint ? 0 : 1,
				);
				assert.equal(
					ordered.filter((op) => op === "stdio").length,
					namedStdio && !namedCheckpoint ? 1 : 0,
				);
				assert.equal(ordered.filter((op) => op === "POST").length, 0);
				if (namedCheckpoint) assert(!ordered.includes("GET"));
				if (forwardLost || namedCheckpoint)
					await assert.rejects(stat(join(output, "submit-intent.json")), {
						code: "ENOENT",
					});
				else {
					const intent = JSON.parse(
						await readFile(join(output, "submit-intent.json")),
					);
					assert.equal(intent.frozen.executionId, intent.frozen.operation.id);
					assert.equal(intent.frozen.executionSource, "eval");
				}
				if (namedCheckpoint) await stat(join(output, "in-flight.json"));
				else
					await assert.rejects(stat(join(output, "in-flight.json")), {
						code: "ENOENT",
					});
			} else if (ordinaryResume) {
				assert.deepEqual(
					calls.filter(([method]) => method === "POST"),
					[
						["POST", "/internal/runtime/v3/authorizations/renew"],
						["POST", "/internal/runtime/v4/events/read"],
					],
				);
				await assert.rejects(stat(join(output, "submit-intent.json")), {
					code: "ENOENT",
				});
			} else if (scenario === "ready-continues") {
				assert.deepEqual(ordered.slice(0, 8), [
					"hash",
					"hash",
					"forward",
					"GET",
					"GET",
					"hash",
					"forward",
					"GET",
				]);
				assert.equal(ordered.at(-1), "POST");
				assert.equal(
					ordered.filter((operation) => operation === "POST").length,
					1,
				);
				await stat(join(output, "submit-intent.json"));
			} else if (
				scenario === "ready-forward-after-submit" ||
				Object.hasOwn(terminalDiagnostics, scenario)
			) {
				assert.deepEqual(ordered.slice(0, 3), ["hash", "hash", "forward"]);
				assert.equal(
					calls.filter(
						([method, path]) =>
							method === "POST" && path === "/internal/runtime/v4/turns",
					).length,
					1,
				);
				await stat(join(output, "submit-intent.json"));
			} else if (controlledRunner) {
				assert.deepEqual(
					ordered.filter((operation) => operation !== "GET"),
					scenario === "ready-missing-result" ? ["hash", "forward"] : ["hash"],
				);
				await assert.rejects(stat(join(output, "submit-intent.json")), {
					code: "ENOENT",
				});
			} else if (scenario === "ready-hash-mismatch") {
				assert.deepEqual(ordered, ["hash", "hash"]);
			} else {
				assert.deepEqual(ordered, ["hash", "hash", "forward"]);
			}
			if (wrongReadyKey) {
				assert.deepEqual(ordered, []);
				await assert.rejects(stat(join(output, "pod-startup.receipt.json")), {
					code: "ENOENT",
				});
				return;
			}
			const startup = JSON.parse(
				await readFile(join(output, "pod-startup.receipt.json"), "utf8"),
			);
			assert.equal(startup.sourceCommit, job.sourceCommit);
			assert.equal(startup.durationsSeconds.createToReady, 12);
			assert.equal(
				startup.eventRead,
				scenario === "ready-events-unavailable" ? "unavailable" : "unknown",
			);
			assert.equal(JSON.stringify(startup).includes(secret), false);
			assert.equal(startup.cache.imageAlreadyPresent, null);
			assert(
				calls.some((args) =>
					args.includes("involvedObject.uid=fixture-pod-uid"),
				),
			);
			await assert.rejects(readFile(receiptFile), { code: "ENOENT" });
			return;
		}
		assert.equal(
			calls.some(
				(args) => args.includes("port-forward") || args.includes("exec"),
			),
			false,
		);
		const receiptBytes = await readFile(receiptFile, "utf8");
		assert.equal(receiptBytes.includes(secret), false);
		const receipt = JSON.parse(receiptBytes);
		assert.equal(receipt.stage, "pod-ready");
		assert.equal(receipt.modelCallAttempted, false);
		assert.equal(receipt.imageDigest, job.imageDigest);
		assert.equal(receipt.sourceSha, job.sourceCommit);
		assert.equal(
			receipt.podReadyTimeoutSeconds,
			scenario === "custom-wait-failed" ? 2700 : 900,
		);
		assert.equal(
			receipt.readback,
			scenario === "readback-failed"
				? "unavailable"
				: scenario === "identity-drift"
					? "identity-mismatch"
					: "matched",
		);
		if (receipt.readback === "matched")
			assert.deepEqual(receipt.waitingReasons, [
				scenario === "unsafe-reason" ? "Unknown" : "ContainerCreating",
			]);
		assert.match(result.stderr, /TEMPLATE_POD_READINESS_FAILED/u);
	});
}

test("#5506 a preview measurement refuses an App source without its render modules", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "ack-preview-app-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const bin = join(directory, "bin");
	const app = join(directory, "app");
	await mkdir(bin);
	await mkdir(app);
	const calls = join(directory, "calls");
	await writeFile(calls, "");
	await writeFile(
		join(bin, "kubectl"),
		`#!/bin/sh\necho "$@" >> ${JSON.stringify(calls)}\n`,
		{ mode: 0o700 },
	);
	const grant = join(directory, "grant.pem");
	const token = join(directory, "token");
	const relayKey = join(directory, "relay-key");
	const { privateKey } = generateKeyPairSync("ed25519");
	await writeFile(grant, privateKey.export({ type: "pkcs8", format: "pem" }), {
		mode: 0o600,
	});
	await writeFile(token, "fixture-token", { mode: 0o600 });
	await writeFile(relayKey, "synthetic-relay-credential-0123456789012345", {
		mode: 0o600,
	});
	const file = join(directory, "job.json");
	await writeFile(
		file,
		JSON.stringify({
			...baseJob,
			worktree: app,
			outputDirectory: join(directory, "output"),
			grantPrivateKeyFile: grant,
			runtimeServiceTokenFile: token,
			relayKeyFile: relayKey,
		}),
		{ mode: 0o600 },
	);
	const result = await promisify(execFile)(
		process.execPath,
		[script, file, "--preview-diagnostics"],
		{
			encoding: "utf8",
			timeout: 20_000,
			env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
		},
	).catch((error) => error);
	assert.equal(result.code, 1);
	assert.equal(
		result.stderr,
		"TEMPLATE_PREFLIGHT_FAILED stage=input-preparation code=PREFLIGHT_APP_SOURCE_UNSUPPORTED\n",
	);
	assert.equal(await readFile(calls, "utf8"), "");
});

const executorPolicy = {
	resources: {
		requests: { cpu: "250m", memory: "256Mi" },
		limits: { cpu: "1", memory: "512Mi" },
	},
	tmpSizeLimit: "128Mi",
	placement: { architecture: "amd64" },
};
const executorModelEgress = [{ destination: { ip: "192.0.2.1" }, port: 443 }];
const executorDnsEgress = [
	{ namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
];
const executorJob = {
	...baseJob,
	templateId: "codex",
	driver: "codex",
	protocol: "openai-responses-v1",
	imageReference: `ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@${baseJob.imageDigest}`,
	resourceProfileRef: "small",
	modelEgress: executorModelEgress,
	dnsEgress: executorDnsEgress,
	resources: {
		requests: { cpu: "100m", memory: "128Mi" },
		limits: baseJob.expectedResourceLimits,
	},
	codexSessionExecutor: executorPolicy,
	storageSize: "20Gi",
	storageClassName: "test-essd",
	placement: {
		nodeSelector: { type: "virtual-kubelet", "kubernetes.io/arch": "amd64" },
		tolerations: [
			{
				key: "virtual-kubelet.io/provider",
				operator: "Equal",
				value: "alibabacloud",
				effect: "NoSchedule",
			},
		],
	},
};

for (const transport of [undefined, "paseo-sdk-pod"]) {
	test(`p3 writer key matches four real preflight renders with ${transport ?? "native"} jobs`, () => {
		const { publicKey, privateKey } = generateKeyPairSync("ed25519");
		const other = generateKeyPairSync("ed25519");
		const ids = new Set();
		for (const templateId of ["claude", "codex", "opencode", "pi"]) {
			const { initialRelay: _relay, ...target } = initialTarget();
			const job = {
				...baseJob,
				...target,
				templateId,
				driver: templateId === "opencode" ? "acp" : templateId,
				protocol:
					templateId === "codex" ? "openai-responses-v1" : baseJob.protocol,
				transport,
				resourceProfileRef: "fixture-profile",
				storageSize: "20Gi",
				storageClassName: "test-essd",
				...(templateId === "codex" && {
					codexSessionExecutor: executorJob.codexSessionExecutor,
					imageReference: executorJob.imageReference,
					placement: executorJob.placement,
				}),
			};
			const measurement = initialMeasurement(publicKey);
			ids.add(measurement.measureId);
			const render = (key) =>
				renderTemplatePreflightPod({
					job,
					owner: "initial-render",
					publicKey: key.export({ type: "spki", format: "pem" }),
					serviceToken: "synthetic-test-service-token",
					modelConfig: "{}",
				}).pod;
			const pod = render(publicKey);
			checkInitialSigner(measurement, privateKey);
			checkInitialGrant(measurement, pod);
			checkInitialGrant(measurement, structuredClone(pod));
			const drift = /PREFLIGHT_NETWORK_DRIFT/;
			assert.throws(
				() => checkInitialSigner(measurement, other.privateKey),
				drift,
			);
			// A matching App render and Pod can both carry the wrong batch key.
			assert.throws(
				() => checkInitialGrant(measurement, render(other.publicKey)),
				drift,
			);
			for (const field of [
				"GRANT_ISSUER",
				"GRANT_KEY_ID",
				"GRANT_PUBLIC_KEY",
				"WORKER_ID",
			]) {
				const moved = structuredClone(pod);
				const env = moved.spec.containers[0].env;
				const name = "AGENT_INFRA_RUNTIME_" + field;
				const original = env.find((item) => item.name === name);
				env.push({ ...original });
				assert.throws(() => checkInitialGrant(measurement, moved), drift);
				env.splice(env.indexOf(original), 1);
				env.at(-1).valueFrom = { secretKeyRef: { name: "unverified" } };
				assert.throws(() => checkInitialGrant(measurement, moved), drift);
				env.pop();
				assert.throws(() => checkInitialGrant(measurement, moved), drift);
			}
		}
		assert.equal(ids.size, 4);
	});
}

test("Codex SDK preflight retains global Native policy without creating a Native executor", () => {
	const fixture = executorFixture({
		...executorJob,
		transport: "paseo-sdk-pod",
	});
	assert.equal(fixture.rendered.binding, undefined);
	assert.equal(fixture.rendered.pod.spec.containers.length, 2);
	assert.equal(fixture.rendered.pod.spec.initContainers, undefined);
	assert.equal(fixture.rendered.pod.spec.containers[1].env[0].value, "codex");
	assert.equal(fixture.observe().observedExecutorResources, undefined);
	assert.equal(fixture.observe().observedInitResources, undefined);
});

test("single-container preflight keeps the full control resource envelope", () => {
	const job = {
		...executorJob,
		codexSessionExecutor: undefined,
		resources: {
			requests: {
				...executorJob.resources.requests,
				"ephemeral-storage": "256Mi",
			},
			limits: { ...executorJob.resources.limits, "ephemeral-storage": "1Gi" },
		},
		expectedResourceLimits: {
			...executorJob.expectedResourceLimits,
			"ephemeral-storage": "1Gi",
		},
	};
	assert.doesNotThrow(() => validateTemplatePreflightJob(job));
	const fixture = executorFixture(job);
	assert.deepEqual(
		fixture.rendered.pod.spec.containers[0].resources,
		job.resources,
	);
	assert.doesNotThrow(fixture.observe);
	fixture.observed.spec.containers[0].resources.limits["ephemeral-storage"] =
		"1025Mi";
	assert.doesNotThrow(fixture.observe);
	fixture.observed.spec.containers[0].resources.limits.memory = "3Gi";
	assert.throws(
		fixture.observe,
		(error) => error.message === "EXECUTOR_LAYOUT_DRIFT_CONTAINER_RESOURCES",
	);
	for (const limits of [
		{ ...job.resources.limits, gpu: "1" },
		{ ...job.resources.limits, "ephemeral-storage": "0" },
	])
		assert.throws(() =>
			validateTemplatePreflightJob({
				...job,
				resources: { ...job.resources, limits },
			}),
		);
});

function executorFixture(job = executorJob) {
	const rendered = renderTemplatePreflightPod({
		job,
		owner: "test-owner-123",
		publicKey: "synthetic-public-key",
		modelConfig: "{}",
		serviceToken: "synthetic-service-token",
	});
	rendered.pod.metadata.uid = "owned-pod";
	rendered.pvc.metadata.uid = "owned-pvc";
	rendered.serviceAccount.metadata.uid = "owned-service-account";
	rendered.networkPolicy.metadata.uid = "owned-network-policy";
	const observed = structuredClone(rendered.pod);
	observed.spec.nodeName = job.expectedNodePrefix ?? "virtual-kubelet-test";
	const node = {
		metadata: {
			name: observed.spec.nodeName,
			uid: "approved-node-uid",
			labels: { "kubernetes.io/arch": "amd64", "kubernetes.io/os": "linux" },
		},
	};
	observed.status = {
		phase: "Running",
		containerStatuses: observed.spec.containers.map((container) => ({
			name: container.name,
			ready: true,
			restartCount: 0,
			imageID: `containerd://${job.imageDigest}`,
			containerID: `containerd://${container.name}`,
			state: { running: { startedAt: "2026-10-30T00:00:10Z" } },
		})),
		...(rendered.binding
			? {
					initContainerStatuses: [
						{
							name: "codex-session-workspace-init",
							restartCount: 0,
							imageID: `containerd://${job.imageDigest}`,
							state: { terminated: { exitCode: 0 } },
						},
					],
				}
			: {}),
	};
	const pvc = structuredClone(rendered.pvc);
	pvc.status = { phase: "Bound", capacity: { storage: "20Gi" } };
	const serviceAccount = structuredClone(rendered.serviceAccount);
	const networkPolicy = structuredClone(rendered.networkPolicy);
	return {
		rendered,
		observed,
		pvc,
		serviceAccount,
		networkPolicy,
		node,
		observe: () =>
			observeTemplatePreflightLayout(
				job,
				rendered,
				observed,
				pvc,
				serviceAccount,
				networkPolicy,
				node,
			),
	};
}

test("accepts Kubernetes omission of an empty imagePullSecrets array", () => {
	const fixture = executorFixture();
	assert.deepEqual(fixture.rendered.pod.spec.imagePullSecrets, []);
	assert.doesNotThrow(fixture.observe);
	delete fixture.observed.spec.imagePullSecrets;
	assert.doesNotThrow(fixture.observe);
	assert.equal(Object.hasOwn(fixture.observed.spec, "imagePullSecrets"), false);
});

test("#5507 pull Secrets and the pull policy are not read", () => {
	for (const value of [null, {}, "invalid", [{ name: "unexpected" }]]) {
		const fixture = executorFixture();
		fixture.observed.spec.imagePullSecrets = value;
		assert.doesNotThrow(fixture.observe);
	}
	const requiredJob = {
		...executorJob,
		imagePullSecret: "expected-pull-secret",
	};
	for (const value of [[], [{ name: "different" }], undefined]) {
		const fixture = executorFixture(requiredJob);
		if (value === undefined) delete fixture.observed.spec.imagePullSecrets;
		else fixture.observed.spec.imagePullSecrets = value;
		assert.doesNotThrow(fixture.observe);
	}
	const fixture = executorFixture();
	delete fixture.observed.spec.imagePullSecrets;
	fixture.observed.spec.containers[0].imagePullPolicy = "Always";
	assert.doesNotThrow(fixture.observe);
});

const inheritedExecutorJob = {
	...executorJob,
	placement: undefined,
	expectedNodePrefix: "cn-hangzhou.10.0.1.219",
	codexSessionExecutor: {
		resources: executorPolicy.resources,
		tmpSizeLimit: "128Mi",
	},
	resources: {
		requests: {
			...executorJob.resources.requests,
			"ephemeral-storage": "256Mi",
		},
		limits: { ...executorJob.resources.limits, "ephemeral-storage": "1Gi" },
	},
	expectedResourceLimits: {
		...executorJob.expectedResourceLimits,
		"ephemeral-storage": "1Gi",
	},
};

for (const [templateId, driver] of [
	["codex", "codex"],
	["claude", "claude"],
	["opencode", "acp"],
	["pi", "pi"],
])
	test(`${templateId} runner placement gate rejects inherited scheduling injections before model execution`, () => {
		const job = {
			...inheritedExecutorJob,
			templateId,
			driver,
			protocol:
				templateId === "codex"
					? "openai-responses-v1"
					: "anthropic-messages-v1",
		};
		const fixture = executorFixture(job);
		const check = (pod) =>
			preflight.assertTemplatePreflightPlacement(job, pod, fixture.node);
		fixture.observed.spec.tolerations = [
			"node.kubernetes.io/not-ready",
			"node.kubernetes.io/unreachable",
		].map((key) => ({
			key,
			operator: "Exists",
			effect: "NoExecute",
			tolerationSeconds: 300,
		}));
		assert.equal(check(fixture.observed).nodeArchitecture, "amd64");
		for (const change of [
			{ nodeSelector: { type: "virtual-kubelet" } },
			{ runtimeClassName: "foreign" },
			{ tolerations: executorJob.placement.tolerations },
			{
				tolerations: [
					{
						key: "node.kubernetes.io/not-ready",
						operator: "Exists",
						effect: "NoSchedule",
					},
				],
			},
			{
				tolerations: [
					{
						key: "node.kubernetes.io/not-ready",
						operator: "Exists",
						effect: "NoExecute",
						tolerationSeconds: 600,
					},
				],
			},
		]) {
			const pod = structuredClone(fixture.observed);
			Object.assign(pod.spec, change);
			assert.throws(() => check(pod), /EXECUTOR_LAYOUT_DRIFT/u);
		}
	});

test("executor and init ephemeral storage is not read; CPU and memory still are", () => {
	const job = structuredClone(inheritedExecutorJob);
	job.codexSessionExecutor.resources.requests["ephemeral-storage"] = "32Mi";
	job.codexSessionExecutor.resources.limits["ephemeral-storage"] = "256Mi";
	for (const role of ["executor", "init"]) {
		const fixture = executorFixture(job);
		const actual =
			role === "executor"
				? fixture.observed.spec.containers[1]
				: fixture.observed.spec.initContainers[0];
		actual.resources.limits["ephemeral-storage"] = "0.25Gi";
		assert.doesNotThrow(fixture.observe);
		actual.resources.limits["ephemeral-storage"] = "512Mi";
		assert.doesNotThrow(fixture.observe);
		actual.resources.limits.memory = "1Gi";
		assert.throws(
			fixture.observe,
			(error) => error.message === "EXECUTOR_LAYOUT_DRIFT_CONTAINER_RESOURCES",
		);
	}
});

test("inherited executor placement adds no scheduling fields and observes full control resources on the approved node", () => {
	const fixture = executorFixture(inheritedExecutorJob);
	for (const key of ["nodeSelector", "tolerations", "runtimeClassName"])
		assert.equal(Object.hasOwn(fixture.rendered.pod.spec, key), false);
	assert.deepEqual(
		fixture.rendered.pod.spec.containers[0].resources,
		inheritedExecutorJob.resources,
	);
	const control = fixture.observed.spec.containers[0];
	control.resources.requests["ephemeral-storage"] = "0.25Gi";
	control.resources.limits["ephemeral-storage"] = "1024Mi";
	const receipt = fixture.observe();
	assert.equal(receipt.nodeUidSha256, preflightHash("approved-node-uid"));
	assert.equal(receipt.nodeArchitecture, "amd64");
	assert.equal(control.resources.limits["ephemeral-storage"], "1024Mi");
});

for (const [name, change] of [
	[
		"node suffix",
		(f) => {
			f.observed.spec.nodeName += "-other";
		},
	],
	[
		"node identity",
		(f) => {
			f.node.metadata.name = "foreign-node";
		},
	],
	[
		"missing node UID",
		(f) => {
			delete f.node.metadata.uid;
		},
	],
	[
		"architecture",
		(f) => {
			f.node.metadata.labels["kubernetes.io/arch"] = "arm64";
		},
	],
	[
		"provider",
		(f) => {
			f.node.metadata.labels.type = "virtual-kubelet";
		},
	],
	[
		"injected selector",
		(f) => {
			f.observed.spec.nodeSelector = { type: "virtual-kubelet" };
		},
	],
	[
		"injected toleration",
		(f) => {
			f.observed.spec.tolerations = executorJob.placement.tolerations;
		},
	],
	[
		"RuntimeClass",
		(f) => {
			f.observed.spec.runtimeClassName = "foreign";
		},
	],
])
	test(`inherited executor observation rejects ${name}`, () => {
		const fixture = executorFixture(inheritedExecutorJob);
		change(fixture);
		assert.throws(fixture.observe, /EXECUTOR_LAYOUT_.*DRIFT/u);
	});

test("inherited executor observation does not read ephemeral-storage or extra resource keys", () => {
	for (const change of [
		(f) => {
			delete f.observed.spec.containers[0].resources.limits[
				"ephemeral-storage"
			];
		},
		(f) => {
			f.observed.spec.containers[0].resources.limits["ephemeral-storage"] =
				"1025Mi";
		},
		(f) => {
			f.observed.spec.containers[0].resources.requests.gpu = "1";
		},
	]) {
		const fixture = executorFixture(inheritedExecutorJob);
		change(fixture);
		assert.doesNotThrow(fixture.observe);
	}
});

for (const expectedNodePrefix of [undefined, "", "virtual-kubelet-test", "*"])
	test(`inherited executor requires an explicit ordinary node target: ${expectedNodePrefix}`, () => {
		assert.throws(
			() =>
				validateTemplatePreflightJob({
					...inheritedExecutorJob,
					expectedNodePrefix,
				}),
			/TEMPLATE_PLACEMENT_INVALID/u,
		);
	});

const projectedSecretVolume = (...names) => ({
	name: "tmp",
	projected: { sources: names.map((name) => ({ secret: { name } })) },
});

const layoutDriftCases = [
	[
		"POD_IDENTITY",
		(f) => {
			f.observed.metadata.deletionTimestamp = "2026-12-09T08:05:12Z";
		},
	],
	[
		"POD_LABELS",
		(f) => {
			f.observed.metadata.labels["agent-infra.validation-scope"] =
				"foreign-scope";
		},
	],
	[
		"POD_UID",
		(f) => {
			f.observed.metadata.uid = "foreign-pod";
		},
	],
	[
		"POD_SPEC",
		(f) => {
			f.observed.spec.serviceAccountName = "default";
		},
	],
	[
		"POD_SPEC",
		(f) => {
			f.observed.spec.automountServiceAccountToken = true;
		},
	],
	[
		"POD_SPEC",
		(f) => {
			f.observed.spec.enableServiceLinks = true;
		},
	],
	[
		"POD_SECURITY_CONTEXT",
		(f) => {
			f.observed.spec.securityContext.runAsUser = 0;
		},
	],
	[
		"POD_SECURITY_CONTEXT",
		(f) => {
			f.observed.spec.securityContext.sysctls = [];
		},
	],
	[
		"POD_ISOLATION",
		(f) => {
			f.observed.spec.hostNetwork = true;
		},
	],
	[
		"POD_ISOLATION",
		(f) => {
			f.observed.spec.ephemeralContainers = [{ name: "debug" }];
		},
	],
	[
		"NODE_SELECTOR",
		(f) => {
			f.observed.spec.nodeSelector = { type: "virtual-kubelet" };
		},
		inheritedExecutorJob,
	],
	[
		"TOLERATIONS",
		(f) => {
			f.observed.spec.tolerations = executorJob.placement.tolerations;
		},
		inheritedExecutorJob,
	],
	[
		"RUNTIME_CLASS",
		(f) => {
			f.observed.spec.runtimeClassName = "foreign";
		},
	],
	[
		"RUNTIME_CLASS",
		(f) => {
			f.observed.spec.runtimeClassName = "foreign";
		},
		inheritedExecutorJob,
	],
	[
		"RUNTIME_CLASS",
		(f) => {
			f.rendered.pod.spec.runtimeClassName = "foreign";
		},
	],
	[
		"VOLUMES",
		(f) => {
			f.observed.spec.volumes[1] = {
				name: "tmp",
				secret: { secretName: "foreign" },
			};
		},
	],
	[
		"VOLUMES",
		(f) => {
			f.observed.spec.volumes[0].persistentVolumeClaim.claimName =
				"foreign-claim";
		},
	],
	[
		"VOLUMES",
		(f) => {
			f.observed.spec.volumes.push({ name: "host", hostPath: { path: "/" } });
		},
	],
	[
		"VOLUMES",
		(f) => {
			f.rendered.pod.spec.volumes[1] = {
				name: "tmp",
				secret: { secretName: "expected" },
			};
			f.observed.spec.volumes[1] = {
				name: "tmp",
				secret: { secretName: "foreign" },
			};
		},
	],
	[
		"VOLUMES",
		(f) => {
			f.rendered.pod.spec.volumes[1] = projectedSecretVolume("expected");
			f.observed.spec.volumes[1] = projectedSecretVolume("foreign");
		},
	],
	[
		"VOLUMES",
		(f) => {
			f.rendered.pod.spec.volumes[1] = projectedSecretVolume("expected");
			f.observed.spec.volumes[1] = projectedSecretVolume("expected", "foreign");
		},
	],
	[
		"CONTAINERS",
		(f) => {
			f.observed.spec.containers.pop();
		},
	],
	[
		"CONTAINER_RESOURCES",
		(f) => {
			f.observed.spec.containers[1].resources.limits.memory = "256Mi";
		},
	],
	[
		"CONTAINER_ENV",
		(f) => {
			f.observed.spec.containers[1].env.push({
				name: "TOKEN",
				value: "synthetic",
			});
		},
	],
	[
		"CONTAINER_VOLUME_MOUNTS",
		(f) => {
			delete f.observed.spec.containers[1].volumeMounts[0].subPath;
		},
	],
	[
		"CONTAINER_PORTS",
		(f) => {
			f.observed.spec.containers[0].ports[0].hostPort = 3003;
		},
	],
	[
		"CONTAINER_SECURITY_CONTEXT",
		(f) => {
			f.observed.spec.containers[0].securityContext.privileged = true;
		},
	],
	[
		"CONTAINER_SPEC",
		(f) => {
			f.observed.spec.containers[1].args = ["--session-executor", "init"];
		},
	],
	[
		"CONTAINER_SPEC",
		(f) => {
			f.observed.spec.containers[0].image = `registry.example.test/foreign@sha256:${"c".repeat(64)}`;
		},
	],
	[
		"NETWORK_LABELS",
		(f) => {
			f.networkPolicy.metadata.labels["agent-infra.validation-scope"] =
				"foreign-scope";
		},
	],
];

test("#5475 each layout drift class throws its fixed sub-code and no compared value", () => {
	for (const [index, [category, change, job]] of layoutDriftCases.entries()) {
		const fixture = executorFixture(job);
		assert.doesNotThrow(fixture.observe, `${index} ${category} baseline`);
		change(fixture);
		assert.throws(
			fixture.observe,
			(error) => error.message === `EXECUTOR_LAYOUT_DRIFT_${category}`,
			`${index} ${category}`,
		);
	}
});

test("#5475 #5507 every thrown layout sub-code is whitelisted and the fixed list is kept", () => {
	const thrown = [
		...new Set(
			layoutDriftCases.map(([category]) => `EXECUTOR_LAYOUT_DRIFT_${category}`),
		),
	].sort();
	assert.equal(thrown.length, 18);
	assert.deepEqual(
		[...productionTemplatePreflightFailureCodes]
			.filter((code) => code.startsWith("EXECUTOR_LAYOUT_DRIFT_"))
			.sort(),
		[
			...thrown,
			"EXECUTOR_LAYOUT_DRIFT_CONTAINER_KEYS",
			"EXECUTOR_LAYOUT_DRIFT_IMAGE_PULL_SECRETS",
		].sort(),
	);
	assert.ok(
		productionTemplatePreflightFailureCodes.has("EXECUTOR_LAYOUT_DRIFT"),
	);
});

test("#5507 AC-2 provider-written defaults and unread fields do not drift the layout", () => {
	// #4093: ECI adds NoExecute defaults without tolerationSeconds.
	const eci = executorFixture();
	for (const key of [
		"node.kubernetes.io/not-ready",
		"node.kubernetes.io/unreachable",
	])
		eci.observed.spec.tolerations.push({
			key,
			operator: "Exists",
			effect: "NoExecute",
		});
	eci.observed.spec.tolerations.push({
		key: "node.kubernetes.io/disk-pressure",
		operator: "Exists",
		effect: "NoSchedule",
	});
	eci.observed.spec.nodeSelector["provider.example.test/zone"] = "a";
	assert.doesNotThrow(eci.observe);
	// #4454: the API omits an empty list; a provider may add its own pull Secret.
	const pull = executorFixture();
	delete pull.observed.spec.imagePullSecrets;
	assert.doesNotThrow(pull.observe);
	pull.observed.spec.imagePullSecrets = [{ name: "provider-pull" }];
	assert.doesNotThrow(pull.observe);
	const unread = executorFixture();
	const spec = unread.observed.spec;
	spec.restartPolicy = "Always";
	spec.containers[0].imagePullPolicy = "Always";
	spec.containers[0].workingDir = "/srv";
	spec.containers[0].readinessProbe.periodSeconds = 10;
	spec.containers[0].ports[0].name = "http";
	spec.volumes[2].emptyDir.sizeLimit = "0.25Gi";
	spec.volumes[0].persistentVolumeClaim.readOnly = true;
	spec.containers[0].resources.limits["ephemeral-storage"] = "1Gi";
	assert.doesNotThrow(unread.observe);
	// The API writes defaultMode into a Secret volume the render declares without it.
	const secretVolume = executorFixture();
	secretVolume.rendered.pod.spec.volumes[1] = {
		name: "tmp",
		secret: { secretName: "expected" },
	};
	secretVolume.observed.spec.volumes[1] = {
		name: "tmp",
		secret: { secretName: "expected", defaultMode: 420 },
	};
	assert.doesNotThrow(secretVolume.observe);
});

test("#5507 forbidden security values are rejected even when the render declares them", () => {
	for (const [category, change] of [
		[
			"CONTAINER_SECURITY_CONTEXT",
			(spec) => {
				spec.containers[0].securityContext.privileged = true;
			},
		],
		[
			"CONTAINER_SECURITY_CONTEXT",
			(spec) => {
				spec.containers[1].securityContext.procMount = "Unmasked";
			},
		],
		[
			"CONTAINER_SECURITY_CONTEXT",
			(spec) => {
				spec.initContainers[0].securityContext.capabilities.add = ["SYS_ADMIN"];
			},
		],
		[
			"RUNTIME_CLASS",
			(spec) => {
				spec.runtimeClassName = "foreign";
			},
		],
		[
			"POD_ISOLATION",
			(spec) => {
				spec.hostPID = true;
			},
		],
	]) {
		const fixture = executorFixture();
		change(fixture.rendered.pod.spec);
		change(fixture.observed.spec);
		assert.throws(
			fixture.observe,
			(error) => error.message === `EXECUTOR_LAYOUT_DRIFT_${category}`,
			category,
		);
	}
});

test("#5507 a pinned ECS measurement runs on the declared node; ECI keeps the virtual-kubelet prefix", () => {
	const job = {
		...ecsJob,
		resourceProfileRef: "small",
		resources: {
			requests: { cpu: "100m", memory: "128Mi" },
			limits: ecsJob.expectedResourceLimits,
		},
		storageSize: "20Gi",
		storageClassName: "test-essd",
		modelEgress: executorModelEgress,
		dnsEgress: executorDnsEgress,
	};
	const fixture = executorFixture(job);
	assert.equal(fixture.observed.spec.nodeName, "cn-hangzhou.10.0.1.219");
	assert.doesNotThrow(fixture.observe);
	// The hostname selector is not read; the node the Pod actually ran on is.
	fixture.observed.spec.nodeSelector["kubernetes.io/hostname"] =
		"cn-hangzhou.10.0.1.2190";
	assert.doesNotThrow(fixture.observe);
	for (const nodeName of [
		"cn-hangzhou.10.0.1.2190",
		"cn-hangzhou.10.0.1.219-other",
	]) {
		fixture.observed.spec.nodeName = nodeName;
		for (const check of [
			fixture.observe,
			() => preflight.assertTemplatePreflightPlacement(job, fixture.observed),
		])
			assert.throws(
				check,
				(error) => error.message === "EXECUTOR_LAYOUT_NODE_DRIFT",
				nodeName,
			);
	}
	const eci = executorFixture();
	eci.observed.spec.nodeName = "virtual-kubelet-cn-hangzhou-k";
	assert.doesNotThrow(eci.observe);
	eci.observed.spec.nodeName = "cn-hangzhou.10.0.1.219";
	assert.throws(
		eci.observe,
		(error) => error.message === "EXECUTOR_LAYOUT_NODE_DRIFT",
	);
});

test("#5475 the production preflight passes a layout drift sub-code through verbatim", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "template-preflight-layout-code-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const fixture = join(dir, "synthetic-error.mjs");
	const job = join(dir, "job.json");
	await writeFile(
		fixture,
		`
		import fs from "node:fs/promises";
		import { syncBuiltinESMExports } from "node:module";
		const lstat = fs.lstat;
		fs.lstat = (path, ...options) => {
			if (path === ${JSON.stringify(job)}) throw new Error("EXECUTOR_LAYOUT_DRIFT_TOLERATIONS");
			return lstat(path, ...options);
		};
		syncBuiltinESMExports();
	`,
	);
	const result = spawnSync(
		process.execPath,
		["--import", fixture, script, "--production-job", job],
		{
			encoding: "utf8",
			timeout: 10_000,
		},
	);
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.equal(result.stderr, "EXECUTOR_LAYOUT_DRIFT_TOLERATIONS\n");
});

test("a complete control envelope must also be declared in expected limits", () => {
	assert.throws(() =>
		validateTemplatePreflightJob({
			...inheritedExecutorJob,
			expectedResourceLimits: baseJob.expectedResourceLimits,
		}),
	);
});

test("executor capacity job requires the official image and bounded matching ECI policy", () => {
	assert.equal(
		validateTemplatePreflightJob(executorJob).codexSessionExecutor,
		executorPolicy,
	);
	for (const change of [
		{ resourceProfileRef: undefined },
		{ storageSize: undefined },
		{ storageClassName: undefined },
		{ imageReference: baseJob.imageReference },
		{ driver: "claude" },
		{
			resources: {
				requests: { cpu: "invalid", memory: "128Mi" },
				limits: baseJob.expectedResourceLimits,
			},
		},
		{
			codexSessionExecutor: {
				...executorPolicy,
				placement: { architecture: "arm64" },
			},
		},
		{
			codexSessionExecutor: {
				...executorPolicy,
				placement: { architecture: "amd64", runtimeClassName: "foreign" },
			},
		},
		{
			placement: {
				...executorJob.placement,
				nodeSelector: {
					...executorJob.placement.nodeSelector,
					"kubernetes.io/hostname": "other-node",
				},
			},
		},
		{ placement: { ...executorJob.placement, tolerations: [] } },
	])
		assert.throws(() =>
			validateTemplatePreflightJob({ ...executorJob, ...change }),
		);
});

test("executor capacity rendering binds a fixed synthetic Conversation and exact credential-free subPath", () => {
	const { rendered, observe } = executorFixture();
	assert.match(rendered.pod.metadata.name, /^sandbox-preflight-/u);
	assert.equal(rendered.binding.podName, rendered.pod.metadata.name);
	assert.equal(
		rendered.binding.conversationId,
		"validation-conversation-test-owner-123",
	);
	assert.equal(rendered.pod.spec.shareProcessNamespace, false);
	assert.deepEqual(
		rendered.pod.spec.initContainers[0].resources,
		executorPolicy.resources,
	);
	assert.deepEqual(
		rendered.pod.spec.containers[1].resources,
		executorPolicy.resources,
	);
	assert.deepEqual(
		rendered.pod.spec.containers[1].env.map((item) => item.name),
		[
			"AGENT_INFRA_CODEX_SESSION_EXECUTOR_BINDING",
			"AGENT_INFRA_RUNTIME_POD_UID",
		],
	);
	assert.deepEqual(rendered.pod.spec.containers[1].volumeMounts, [
		{
			name: "workspace",
			mountPath: rendered.binding.workspaceRoot,
			subPath: rendered.binding.workspaceSubPath,
		},
		{ name: "executor-tmp", mountPath: "/tmp" },
	]);
	assert.deepEqual(observe(), {
		observedExecutorResources: executorPolicy.resources,
		observedInitResources: executorPolicy.resources,
		storageClassName: "test-essd",
		pvcUidSha256: preflightHash("owned-pvc"),
		serviceAccountUidSha256: preflightHash("owned-service-account"),
		networkPolicyUidSha256: preflightHash("owned-network-policy"),
		networkPolicySpecSha256: preflightHash(
			JSON.stringify(rendered.networkPolicy.spec),
		),
		networkDataplaneVerified: false,
	});
});
const preflightHash = (value) =>
	createHash("sha256").update(value).digest("hex");

for (const [name, mutate] of [
	[
		"retiring Pod",
		({ observed }) =>
			(observed.metadata.deletionTimestamp = "2026-10-30T00:01:00Z"),
	],
	[
		"retiring PVC",
		({ pvc }) => (pvc.metadata.deletionTimestamp = "2026-10-30T00:01:00Z"),
	],
	[
		"retiring network policy",
		({ networkPolicy }) =>
			(networkPolicy.metadata.deletionTimestamp = "2026-10-30T00:01:00Z"),
	],

	[
		"extra container",
		({ observed }) =>
			observed.spec.containers.push(
				structuredClone(observed.spec.containers[1]),
			),
	],
	["missing init", ({ observed }) => (observed.spec.initContainers = [])],
	[
		"shared PID",
		({ observed }) => (observed.spec.shareProcessNamespace = true),
	],
	["host namespace", ({ observed }) => (observed.spec.hostNetwork = true)],
	[
		"foreign RuntimeClass",
		({ observed }) => (observed.spec.runtimeClassName = "foreign"),
	],
	[
		"ephemeral container",
		({ observed }) =>
			(observed.spec.ephemeralContainers = [{ name: "foreign" }]),
	],
	["wrong node", ({ observed }) => (observed.spec.nodeName = "foreign-node")],
	[
		"service account drift",
		({ serviceAccount }) =>
			(serviceAccount.automountServiceAccountToken = true),
	],
	[
		"service account token",
		({ serviceAccount }) => (serviceAccount.secrets = [{ name: "foreign" }]),
	],
	[
		"foreign network UID",
		({ networkPolicy }) => (networkPolicy.metadata.uid = "foreign"),
	],
	[
		"network ingress widened",
		({ networkPolicy }) => (networkPolicy.spec.ingress = [{}]),
	],
	[
		"network egress widened",
		({ networkPolicy }) => networkPolicy.spec.egress.push({}),
	],

	[
		"foreign Pod UID",
		({ observed }) => (observed.metadata.uid = "foreign-pod"),
	],
	[
		"control root UID",
		({ observed }) =>
			(observed.spec.containers[0].securityContext.runAsUser = 0),
	],
	[
		"executor privilege",
		({ observed }) =>
			(observed.spec.containers[1].securityContext.privileged = true),
	],
	[
		"executor capability",
		({ observed }) =>
			(observed.spec.containers[1].securityContext.capabilities.add = [
				"SYS_ADMIN",
			]),
	],
	[
		"executor credential env",
		({ observed }) =>
			observed.spec.containers[1].env.push({
				name: "TOKEN",
				value: "synthetic",
			}),
	],
	[
		"executor full PVC",
		({ observed }) =>
			delete observed.spec.containers[1].volumeMounts[0].subPath,
	],
	[
		"executor Host mount",
		({ observed }) =>
			observed.spec.containers[1].volumeMounts.push({
				name: "workspace",
				mountPath: "/host",
			}),
	],
	[
		"executor resource drift",
		({ observed }) =>
			(observed.spec.containers[1].resources.limits.memory = "256Mi"),
	],
	[
		"init failure",
		({ observed }) =>
			(observed.status.initContainerStatuses[0].state.terminated.exitCode = 1),
	],
	[
		"executor restart",
		({ observed }) => (observed.status.containerStatuses[1].restartCount = 1),
	],
	[
		"foreign executor image",
		({ observed }) =>
			(observed.status.containerStatuses[1].imageID = "sha256:foreign"),
	],
	["foreign PVC UID", ({ pvc }) => (pvc.metadata.uid = "foreign-pvc")],
	[
		"foreign PVC owner",
		({ pvc }) =>
			(pvc.metadata.labels["agent-infra.validation-owner"] = "foreign"),
	],
	[
		"foreign storage class",
		({ pvc }) => (pvc.spec.storageClassName = "foreign"),
	],
	["unbound PVC", ({ pvc }) => (pvc.status.phase = "Pending")],
	["unmeasured disk size", ({ pvc }) => (pvc.status.capacity.storage = "40Gi")],
])
	test(`executor capacity readback rejects ${name}`, () => {
		const fixture = executorFixture();
		mutate(fixture);
		assert.throws(fixture.observe);
	});

test("executor readback permits safe API defaults without accepting security overrides", () => {
	const fixture = executorFixture();
	fixture.observed.spec.tolerations.push({
		key: "node.kubernetes.io/not-ready",
		operator: "Exists",
		effect: "NoExecute",
		tolerationSeconds: 300,
	});
	for (const container of [
		...fixture.observed.spec.containers,
		...fixture.observed.spec.initContainers,
	]) {
		container.terminationMessagePath = "/dev/termination-log";
		container.terminationMessagePolicy = "File";
		container.imagePullPolicy = "IfNotPresent";
	}
	fixture.observed.spec.volumes[0].persistentVolumeClaim.readOnly = false;
	for (const key of ["hostPID", "hostIPC", "hostNetwork"])
		delete fixture.observed.spec[key];
	fixture.networkPolicy.spec.ingress = undefined;
	assert.equal(fixture.observe().storageClassName, "test-essd");
});

for (const seconds of [undefined, 300]) {
	test(`executor readback permits standard NoExecute defaults with seconds=${seconds}`, () => {
		const fixture = executorFixture();
		for (const key of [
			"node.kubernetes.io/not-ready",
			"node.kubernetes.io/unreachable",
		]) {
			fixture.observed.spec.tolerations.push({
				key,
				operator: "Exists",
				effect: "NoExecute",
				...(seconds === undefined ? {} : { tolerationSeconds: seconds }),
			});
		}
		assert.equal(fixture.observe().storageClassName, "test-essd");
	});
}

for (const changed of [
	{ tolerationSeconds: null },
	{ tolerationSeconds: 600 },
	{ value: "" },
	{ operator: "Equal", value: "unreviewed" },
	{ effect: "NoSchedule" },
	{ key: "node.kubernetes.io/disk-pressure" },
]) {
	test(`explicit ECI readback does not read tolerations; the inherited placement gate still rejects ${JSON.stringify(changed)}`, () => {
		const entry = {
			key: "node.kubernetes.io/not-ready",
			operator: "Exists",
			effect: "NoExecute",
			...changed,
		};
		const fixture = executorFixture();
		fixture.observed.spec.tolerations.push(entry);
		assert.doesNotThrow(fixture.observe);
		const inherited = executorFixture(inheritedExecutorJob);
		const pod = structuredClone(inherited.observed);
		pod.spec.tolerations = [entry];
		assert.throws(
			() =>
				preflight.assertTemplatePreflightPlacement(
					inheritedExecutorJob,
					pod,
					inherited.node,
				),
			(error) => error.message === "EXECUTOR_LAYOUT_DRIFT_TOLERATIONS",
		);
	});
}

test("non-Codex global executor policy measures only its real control container and PVC", () => {
	const job = {
		...executorJob,
		templateId: "claude",
		driver: "claude",
		protocol: "anthropic-messages-v1",
		imageReference: baseJob.imageReference,
	};
	const fixture = executorFixture(job);
	assert.equal(fixture.rendered.binding, undefined);
	assert.equal(fixture.rendered.pod.spec.containers.length, 1);
	assert.equal(fixture.rendered.pod.spec.initContainers, undefined);
	assert.equal(fixture.observe().observedExecutorResources, undefined);
	assert.equal(fixture.observe().observedInitResources, undefined);
	assert.equal(fixture.observe().storageClassName, "test-essd");
});

test("PVC observation accepts API canonical quantity aliases while retaining positive exact capacity", () => {
	const fixture = executorFixture({ ...executorJob, storageSize: "1.5Gi" });
	fixture.pvc.spec.resources.requests.storage = "1536Mi";
	fixture.pvc.status.capacity.storage = "1610612736";
	assert.equal(fixture.observe().storageClassName, "test-essd");
	for (const invalid of ["0", "invalid", "2Gi"]) {
		fixture.pvc.status.capacity.storage = invalid;
		assert.throws(fixture.observe, /EXECUTOR_PVC_DRIFT/u);
	}
});

for (const scenario of [
	"ready-failed",
	"foreign-pvc-cleanup",
	"foreign-secret-cleanup",
	"private-file-cleanup",
	"p3-expiry-after-secret",
])
	test(`executor CLI creates and safely cleans owned resources: ${scenario}`, async (t) => {
		const initial = scenario === "p3-expiry-after-secret";
		const directory = await mkdtemp(join(tmpdir(), "ack-executor-ready-"));
		t.after(() => rm(directory, { recursive: true, force: true }));
		const bin = join(directory, "bin");
		await mkdir(bin);
		const log = join(directory, "calls.jsonl");
		const state = join(directory, "objects.json");
		const grant = join(directory, "grant.pem");
		const token = join(directory, "token");
		const relayKey = join(directory, "relay-key");
		const { privateKey, publicKey } = generateKeyPairSync("ed25519");
		await writeFile(
			grant,
			privateKey.export({ type: "pkcs8", format: "pem" }),
			{ mode: 0o600 },
		);
		const serviceToken = "synthetic-service-token-0123456789";
		await writeFile(token, `${serviceToken}\n`, {
			mode: 0o600,
		});
		await writeFile(relayKey, "synthetic-model-token-0123456789-0123456789", {
			mode: 0o600,
		});
		const output = join(directory, "output");
		const file = join(directory, "job.json");
		await writeFile(
			file,
			JSON.stringify({
				...executorJob,
				...(initial && {
					...initialTarget(),
					worktree: join(import.meta.dirname, ".."),
				}),
				...(scenario === "ready-failed"
					? { podReadyTimeoutSeconds: 2_700 }
					: {}),
				outputDirectory: output,
				grantPrivateKeyFile: grant,
				runtimeServiceTokenFile: token,
				relayKeyFile: relayKey,
			}),
			{ mode: 0o600 },
		);
		await writeFile(
			join(bin, "kubectl"),
			`#!${process.execPath}
const fs=require('node:fs'),args=process.argv.slice(2),scenario=${JSON.stringify(scenario)},log=${JSON.stringify(log)},state=${JSON.stringify(state)};
fs.appendFileSync(log,JSON.stringify(args)+'\\n');
const plural={pods:'Pod',secrets:'Secret',pvc:'PersistentVolumeClaim',persistentvolumeclaims:'PersistentVolumeClaim',serviceaccounts:'ServiceAccount',serviceaccount:'ServiceAccount',networkpolicies:'NetworkPolicy',networkpolicy:'NetworkPolicy'};
${p3NamespaceReadback}
if(args.includes('create')&&args.includes('secret')){
 const prefix='--from-file=service-token=';
 const path=args.find(arg=>arg.startsWith(prefix)).slice(prefix.length);
 const bytes=fs.readFileSync(path);
 console.log(JSON.stringify({apiVersion:'v1',kind:'Secret',metadata:{},data:{'service-token':bytes.toString('base64')}}));
 process.exit(0);
}
if(args.includes('create')){const object=JSON.parse(fs.readFileSync(0));object.metadata.uid=object.kind+'-owned-uid';object.metadata.resourceVersion='1';const objects=fs.existsSync(state)?JSON.parse(fs.readFileSync(state)):{};objects[object.kind]=object;fs.writeFileSync(state,JSON.stringify(objects));console.log(JSON.stringify(object));process.exit(0);}
if(args.includes('wait')){process.exit(args.includes('--for=delete')?0:1);}
if(args.includes('get')){const kind=plural[args[args.indexOf('get')+1]],object=JSON.parse(fs.readFileSync(state))[kind];if(kind==='Pod')object.status={phase:'Pending',containerStatuses:[{state:{waiting:{reason:'ContainerCreating'}}}]};if((scenario==='foreign-pvc-cleanup'&&kind==='PersistentVolumeClaim')||(scenario==='foreign-secret-cleanup'&&kind==='Secret'))object.metadata.uid='foreign-uid';console.log(JSON.stringify(object));process.exit(0);}
if(args.includes('delete')){const request=JSON.parse(fs.readFileSync(0));if(!request.preconditions?.uid?.endsWith('-owned-uid'))process.exit(4);fs.appendFileSync(log,JSON.stringify({deleteUid:request.preconditions.uid})+'\\n');process.exit(0);}
process.exit(5);
`,
			{ mode: 0o700 },
		);
		const nodeArgs = [];
		if (initial) {
			const clock = join(directory, "clock.cjs");
			await writeFile(
				clock,
				`const fs=require("node:fs"); Date.now=()=>fs.existsSync(${JSON.stringify(state)})?${p3Deadline}:${p3Deadline - 1};`,
			);
			nodeArgs.push("--require", clock);
		}
		if (scenario === "private-file-cleanup") {
			const fault = join(directory, "fail-private-cleanup.cjs");
			await writeFile(
				fault,
				`
const fs = require("node:fs/promises");
const { basename, dirname } = require("node:path");
const remove = fs.rm;
fs.rm = async (path, ...options) => {
  if (dirname(path) === process.env.TMPDIR && basename(path).startsWith("ack-template-private-")) {
    throw new Error("simulated private directory cleanup failure");
  }
  return remove(path, ...options);
};
require("node:module").syncBuiltinESMExports();
`,
			);
			nodeArgs.push("--require", fault);
		}
		const result = initial
			? await runInitialMeasurement(
					repositoryRoot,
					file,
					await readFile(file),
					initialMeasurement(publicKey),
					{
						...process.env,
						...p3Run,
						AGENT_INFRA_P3_INITIAL_WRITE_UNTIL: String(p3Deadline),
						NODE_OPTIONS: `--require=${nodeArgs[1]}`,
						TMPDIR: directory,
						PATH: `${bin}:${process.env.PATH}`,
					},
				)
			: spawnSync(process.execPath, [...nodeArgs, script, file], {
					encoding: "utf8",
					timeout: 15000,
					env: {
						...process.env,
						TMPDIR: directory,
						PATH: `${bin}:${process.env.PATH}`,
					},
				});
		assert.equal(result.status, 1);
		if (initial) {
			const calls = (await readFile(log, "utf8"))
				.trim()
				.split("\n")
				.map(JSON.parse);
			assert(
				!calls
					.flat()
					.some(
						(arg) =>
							typeof arg === "string" &&
							arg.startsWith("--from-file=model-credential="),
					),
			);
			assert.deepEqual(Object.keys(JSON.parse(await readFile(state, "utf8"))), [
				"Secret",
			]);
			assert.deepEqual(
				calls.filter((entry) => entry.deleteUid),
				[{ deleteUid: "Secret-owned-uid" }],
			);
			assert.equal(
				calls.some(
					(args) => Array.isArray(args) && args.includes("port-forward"),
				),
				false,
			);
			assert.equal(
				(await readdir(directory)).some((name) =>
					name.startsWith("ack-template-private-"),
				),
				false,
			);
			return;
		}
		assert.match(
			result.stderr,
			scenario === "ready-failed"
				? /TEMPLATE_POD_READINESS_FAILED/u
				: scenario === "private-file-cleanup"
					? /PREFLIGHT_PRIVATE_CLEANUP_FAILED/u
					: /PREFLIGHT_CLEANUP_FAILED/u,
		);
		assert.doesNotMatch(result.stdout, /"status":"passed"/u);
		const { Secret } = JSON.parse(await readFile(state, "utf8"));
		assert.equal(
			Buffer.from(Secret.data["service-token"], "base64").toString(),
			serviceToken,
		);
		assert.equal(
			`${result.stdout}${result.stderr}`.includes("synthetic-service-token"),
			false,
		);
		const calls = (await readFile(log, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert(
			calls
				.flat()
				.some(
					(arg) =>
						typeof arg === "string" &&
						arg.startsWith("--from-file=model-credential="),
				),
		);
		assert.equal(
			calls.filter(
				(args) =>
					Array.isArray(args) &&
					args.includes("create") &&
					!args.includes("secret"),
			).length,
			5,
		);
		if (scenario === "ready-failed") {
			assert.ok(
				calls.some(
					(args) =>
						Array.isArray(args) &&
						args.includes("--for=condition=Ready") &&
						args.includes("--timeout=2700s"),
				),
			);
			const readiness = JSON.parse(
				await readFile(join(output, "pod-readiness-failure.json"), "utf8"),
			);
			assert.equal(readiness.podReadyTimeoutSeconds, 2_700);
			assert.equal(readiness.modelCallAttempted, false);
		}

		const deleted = calls
			.filter((entry) => !Array.isArray(entry))
			.map((entry) => entry.deleteUid);
		assert(deleted.includes("Pod-owned-uid"));
		assert.equal(
			deleted.includes("PersistentVolumeClaim-owned-uid"),
			scenario !== "foreign-pvc-cleanup",
		);
		assert.equal(
			deleted.includes("Secret-owned-uid"),
			scenario !== "foreign-secret-cleanup",
		);

		const identity = JSON.parse(
			await readFile(join(output, "owned-resource-identities.json")),
		);
		assert.equal(identity.resources.length, 5);
		assert.equal(identity.sourceCommit, executorJob.sourceCommit);
		assert.equal(identity.templateId, executorJob.templateId);
		assert.equal(
			identity.resources.every((resource) =>
				resource.uid.endsWith("-owned-uid"),
			),
			true,
		);
		assert.equal(
			JSON.stringify(identity).includes("synthetic-service-token"),
			false,
		);
		const outputs = await readdir(output);
		assert.equal(
			outputs.some(
				(name) =>
					name.startsWith(".attestation-") ||
					name.startsWith(".service-token-") ||
					name.startsWith(".model-credential-"),
			),
			false,
		);
		assert.equal(
			(await readdir(directory)).some((name) =>
				name.startsWith("ack-template-private-"),
			),
			scenario === "private-file-cleanup",
		);
	});

for (const readback of ["start", "terminal"])
	test(`#5507 AC-1 the executor CLI reports a ${readback} readback image drift by its layout category`, async (t) => {
		const directory = await mkdtemp(join(tmpdir(), "ack-executor-layout-"));
		t.after(() => rm(directory, { recursive: true, force: true }));
		const bin = join(directory, "bin");
		await mkdir(bin);
		const log = join(directory, "calls.jsonl");
		const state = join(directory, "objects.json");
		const output = join(directory, "output");
		const measured = join(output, "template-model-preflight.receipt.json");
		const grant = join(directory, "grant.pem");
		const token = join(directory, "token");
		const relayKey = join(directory, "relay-key");
		const { privateKey } = generateKeyPairSync("ed25519");
		await writeFile(
			grant,
			privateKey.export({ type: "pkcs8", format: "pem" }),
			{ mode: 0o600 },
		);
		await writeFile(token, "synthetic-service-token-0123456789\n", {
			mode: 0o600,
		});
		await writeFile(relayKey, "synthetic-model-token-0123456789-0123456789", {
			mode: 0o600,
		});
		const file = join(directory, "job.json");
		await writeFile(
			file,
			JSON.stringify({
				...executorJob,
				outputDirectory: output,
				grantPrivateKeyFile: grant,
				runtimeServiceTokenFile: token,
				relayKeyFile: relayKey,
			}),
			{ mode: 0o600 },
		);
		// Same digest, other repository: only the whitelisted image reference drifts.
		const foreignImage = `registry.example.test/foreign@${executorJob.imageDigest}`;
		await writeFile(
			join(bin, "kubectl"),
			`#!${process.execPath}
const fs=require('node:fs'),args=process.argv.slice(2),log=${JSON.stringify(log)},state=${JSON.stringify(state)};
const readback=${JSON.stringify(readback)},measured=${JSON.stringify(measured)},foreign=${JSON.stringify(foreignImage)},digest=${JSON.stringify(executorJob.imageDigest)};
fs.appendFileSync(log,JSON.stringify(args)+'\\n');
const plural={pods:'Pod',pod:'Pod',secrets:'Secret',pvc:'PersistentVolumeClaim',persistentvolumeclaims:'PersistentVolumeClaim',serviceaccounts:'ServiceAccount',serviceaccount:'ServiceAccount',networkpolicies:'NetworkPolicy',networkpolicy:'NetworkPolicy'};
if(args.includes('create')&&args.includes('secret')){console.log(JSON.stringify({apiVersion:'v1',kind:'Secret',metadata:{},data:{}}));process.exit(0);}
if(args.includes('create')){const object=JSON.parse(fs.readFileSync(0));object.metadata.uid=object.kind+'-owned-uid';object.metadata.resourceVersion='1';object.metadata.creationTimestamp='2026-10-30T00:00:00Z';const objects=fs.existsSync(state)?JSON.parse(fs.readFileSync(state)):{};objects[object.kind]=object;fs.writeFileSync(state,JSON.stringify(objects));console.log(JSON.stringify(object));process.exit(0);}
if(args.includes('delete')){fs.readFileSync(0);process.exit(0);}
if(args.includes('wait')){process.exit(0);}
if(args.includes('events')){console.log('{"items":[]}');process.exit(0);}
if(args.includes('exec')){console.log('c'.repeat(64));process.exit(0);}
if(args.includes('port-forward')){
 const port=Number(args.at(-1).split(':')[0]);
 require('node:http').createServer((req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end('{}');})
  .listen(port,'127.0.0.1',()=>console.log('Forwarding from 127.0.0.1:'+port+' -> 3003'));
 return;
}
if(args.includes('get')){
 const kind=plural[args[args.indexOf('get')+1]],object=JSON.parse(fs.readFileSync(state))[kind];
 if(kind==='Pod'){
  object.spec.nodeName='virtual-kubelet-test';
  object.status={phase:'Running',conditions:[{type:'Ready',status:'True',lastTransitionTime:'2026-10-30T00:00:12Z'}],
   containerStatuses:object.spec.containers.map(c=>({name:c.name,ready:true,restartCount:0,imageID:'containerd://'+digest,containerID:'containerd://'+c.name,state:{running:{startedAt:'2026-10-30T00:00:10Z'}}})),
   initContainerStatuses:object.spec.initContainers.map(c=>({name:c.name,restartCount:0,imageID:'containerd://'+digest,state:{terminated:{exitCode:0}}}))};
  if(readback==='start'||fs.existsSync(measured))object.spec.containers[0].image=foreign;
 }
 if(kind==='PersistentVolumeClaim')object.status={phase:'Bound',capacity:{storage:object.spec.resources.requests.storage}};
 console.log(JSON.stringify(object));process.exit(0);
}
process.exit(5);
`,
			{ mode: 0o700 },
		);
		// The terminal case replaces the runner: it reports a completed measurement once the forward is ready.
		const runnerFixture = join(directory, "runner-fixture.mjs");
		await writeFile(
			runnerFixture,
			`
import { writeFileSync } from "node:fs";
if (process.argv[1]?.endsWith("/template-model-preflight-runner.mts")) {
 process.on("message", () => {
  writeFileSync(${JSON.stringify(measured)}, JSON.stringify(${JSON.stringify({
		imageDigest: executorJob.imageDigest,
		sourceCommit: executorJob.sourceCommit,
		terminalStatus: "completed",
		replyMatched: true,
		submittedAt: 1,
		validatedAt: 2,
		modelOperationCount: 1,
	})}), { mode: 0o600 });
  process.exit(0);
 });
 process.send({ podUid: "Pod-owned-uid" });
 await new Promise(() => {});
}
`,
		);
		const env = {
			...process.env,
			TMPDIR: directory,
			PATH: `${bin}:${process.env.PATH}`,
		};
		if (readback === "terminal") {
			const listener = createServer();
			env.AGENT_INFRA_PREFLIGHT_PORT = String(
				await listenOnFixtureForwardPort(listener),
			);
			listener.close();
			await once(listener, "close");
			env.NODE_OPTIONS = `--import=${runnerFixture}`;
		}
		const result = await promisify(execFile)(process.execPath, [script, file], {
			encoding: "utf8",
			timeout: 30_000,
			env,
		}).catch((error) => error);
		assert.equal(result.code, 1);
		assert.equal(
			result.stderr.trim().split("\n").at(-1),
			"EXECUTOR_LAYOUT_DRIFT_CONTAINER_SPEC",
		);
		const calls = (await readFile(log, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		// The start drift stops before the module hash and the forward, so no model request is sent.
		assert.equal(
			calls.some(
				(args) => args.includes("exec") || args.includes("port-forward"),
			),
			readback === "terminal",
		);
		if (readback === "terminal") await stat(measured);
		await assert.rejects(stat(join(output, "runtime-capacity.receipt.json")), {
			code: "ENOENT",
		});
		// The owned Pod is still removed after the drift.
		assert(
			calls.some(
				(args) =>
					args.includes("delete") &&
					args.some((arg) => /\/pods\/sandbox-preflight-/u.test(arg)),
			),
		);
	});

test("capacity networking is default deny with only exact approved model and DNS destinations", () => {
	const { rendered } = executorFixture();
	assert.equal(rendered.serviceAccount.automountServiceAccountToken, false);
	assert.equal(
		rendered.pod.spec.serviceAccountName,
		rendered.serviceAccount.metadata.name,
	);
	assert.deepEqual(rendered.networkPolicy.spec.ingress, []);
	assert.deepEqual(rendered.networkPolicy.spec.policyTypes, [
		"Ingress",
		"Egress",
	]);
	assert.deepEqual(rendered.networkPolicy.spec.egress, [
		{
			to: [{ ipBlock: { cidr: "192.0.2.1/32" } }],
			ports: [{ protocol: "TCP", port: 443 }],
		},
		{
			to: [
				{
					namespaceSelector: {
						matchLabels: { "kubernetes.io/metadata.name": "kube-system" },
					},
					podSelector: { matchLabels: { "k8s-app": "kube-dns" } },
				},
			],
			ports: [
				{ protocol: "UDP", port: 53 },
				{ protocol: "TCP", port: 53 },
			],
		},
	]);
	for (const change of [
		{ modelEgress: [] },
		{ modelEgress: [{ destination: { cidr: "0.0.0.0/0" }, port: 443 }] },
		{ modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 5432 }] },
		{
			modelEgress: [
				{
					destination: { namespace: "foreign", podLabels: { app: "database" } },
					port: 443,
				},
			],
		},
		{ dnsEgress: [] },
		{ dnsEgress: [{ cidr: "0.0.0.0/0" }] },
		{ dnsEgress: [{ namespace: "kube-system", podLabels: {} }] },
		{ dnsEgress: [{ namespace: "*", podLabels: { app: "dns" } }] },
		{
			dnsEgress: [
				{ namespace: "kube-system", podLabels: { "invalid key": "dns" } },
			],
		},
	])
		assert.throws(
			() => validateTemplatePreflightJob({ ...executorJob, ...change }),
			/PREFLIGHT_EGRESS_INVALID/u,
		);
});

test("only explicitly approved provider topology labels are accepted after scheduling", () => {
	const job = {
		...executorJob,
		allowedPodTopologyLabelValues: {
			"topology.kubernetes.io/region": ["test-region"],
			"topology.kubernetes.io/zone": ["test-zone-a"],
		},
	};
	const fixture = executorFixture(job);
	fixture.observed.metadata.labels["topology.kubernetes.io/region"] =
		"test-region";
	fixture.observed.metadata.labels["topology.kubernetes.io/zone"] =
		"test-zone-a";
	assert.equal(fixture.observe().storageClassName, "test-essd");
	fixture.observed.metadata.labels["topology.kubernetes.io/zone"] =
		"foreign-zone";
	assert.throws(fixture.observe, /PREFLIGHT_TOPOLOGY_DRIFT/u);
	for (const invalid of [
		{ "arbitrary-label": ["value"] },
		{ "topology.kubernetes.io/region": [] },
		{ "topology.kubernetes.io/zone": ["*"] },
	])
		assert.throws(
			() =>
				validateTemplatePreflightJob({
					...executorJob,
					allowedPodTopologyLabelValues: invalid,
				}),
			/PREFLIGHT_TOPOLOGY_INVALID/u,
		);
});

for (const role of ["control", "executor", "init"]) {
	test(`capacity observation accepts numeric resource aliases for ${role} without changing raw evidence`, () => {
		const fixture = executorFixture();
		const container =
			role === "control"
				? fixture.observed.spec.containers[0]
				: role === "executor"
					? fixture.observed.spec.containers[1]
					: fixture.observed.spec.initContainers[0];
		container.resources =
			role === "control"
				? {
						requests: { cpu: "0.1", memory: "0.125Gi" },
						limits: { cpu: "1000m", memory: "2048Mi" },
					}
				: {
						requests: { cpu: "0.25", memory: "0.25Gi" },
						limits: { cpu: "1000m", memory: "0.5Gi" },
					};
		const raw = structuredClone(container.resources);
		const receipt = fixture.observe();
		assert.deepEqual(container.resources, raw);
		if (role === "executor")
			assert.deepEqual(receipt.observedExecutorResources, raw);
		if (role === "init") assert.deepEqual(receipt.observedInitResources, raw);
	});
}

test("capacity observation accepts numeric tmp size aliases without changing the live projection", () => {
	const fixture = executorFixture();
	for (const volume of fixture.observed.spec.volumes) {
		if (volume.emptyDir) volume.emptyDir.sizeLimit = "0.125Gi";
	}
	fixture.observe();
	assert.equal(fixture.observed.spec.volumes[1].emptyDir.sizeLimit, "0.125Gi");
	assert.equal(fixture.observed.spec.volumes[2].emptyDir.sizeLimit, "0.125Gi");
});

for (const [role, field, value] of [
	["control", "cpu", "0.2"],
	["executor", "memory", "0.125Gi"],
	["init", "cpu", "0.5"],
]) {
	test(`resource normalization still rejects changed ${role} ${field}`, () => {
		const fixture = executorFixture();
		const container =
			role === "control"
				? fixture.observed.spec.containers[0]
				: role === "executor"
					? fixture.observed.spec.containers[1]
					: fixture.observed.spec.initContainers[0];
		container.resources.requests[field] = value;
		assert.throws(fixture.observe, /EXECUTOR_LAYOUT_DRIFT/u);
	});
}

for (const role of ["control", "executor", "init"]) {
	test(`layout does not read extra ${role} resource keys`, () => {
		const fixture = executorFixture();
		const container =
			role === "control"
				? fixture.observed.spec.containers[0]
				: role === "executor"
					? fixture.observed.spec.containers[1]
					: fixture.observed.spec.initContainers[0];
		container.resources.limits["ephemeral-storage"] = "1Gi";
		assert.doesNotThrow(fixture.observe);
	});
}

test("tmp emptyDir size is not read", () => {
	for (const size of ["0.25Gi", undefined, "invalid", "0"]) {
		const fixture = executorFixture();
		fixture.observed.spec.volumes[2].emptyDir.sizeLimit = size;
		assert.doesNotThrow(fixture.observe);
	}
});

test("API canonical values match fractional executor policy quantities without rewriting the policy", () => {
	const job = {
		...executorJob,
		codexSessionExecutor: {
			...executorPolicy,
			resources: {
				requests: { cpu: "0.25", memory: "0.25Gi" },
				limits: { cpu: "1", memory: "0.5Gi" },
			},
			tmpSizeLimit: "0.125Gi",
		},
	};
	const fixture = executorFixture(job);
	fixture.observed.spec.containers[1].resources = structuredClone(
		executorPolicy.resources,
	);
	fixture.observed.spec.initContainers[0].resources = structuredClone(
		executorPolicy.resources,
	);
	fixture.observed.spec.volumes[2].emptyDir.sizeLimit = "128Mi";
	const receipt = fixture.observe();
	assert.equal(receipt.observedExecutorResources.limits.memory, "512Mi");
	assert.equal(receipt.observedInitResources.requests.cpu, "250m");
	assert.equal(job.codexSessionExecutor.resources.limits.memory, "0.5Gi");
	assert.equal(job.codexSessionExecutor.tmpSizeLimit, "0.125Gi");
});

test("single-Agent publisher refuses a Codex job on the wrong Session compute before creating resources", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "ack-publisher-placement-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const target = {
		sourceCommit: executorJob.sourceCommit,
		namespace: executorJob.namespace,
		clusterUid: "cluster-test",
		namespaceUid: "namespace-test",
		installationId: "installation-test",
	};
	const job = {
		...executorJob,
		transport: "paseo-sdk-pod",
		codexSessionExecutor: undefined,
		validationContext: target,
		kubeconfig: join(dir, "worker.json"),
	};
	const expected = { ...job, context: target };
	const file = join(dir, "job.json");
	await writeFile(
		join(dir, "kubectl"),
		`#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[4] !== "get") process.exit(3);
const ctx = ${JSON.stringify(target)};
if (args[5] === "namespace") {
	console.log(JSON.stringify({metadata: args[6] === "kube-system" ? {uid:ctx.clusterUid} :
		{name:ctx.namespace, uid:ctx.namespaceUid, labels:{"agent-infra.agora.io/bootstrap-id":ctx.installationId}}}));
} else if (args[5] === "pods,deployments,replicasets") {
	process.stdout.write(fs.readFileSync(args[1]));
} else process.exit(3);`,
		{ mode: 0o700 },
	);
	const originalPath = process.env.PATH;
	process.env.PATH = dir + ":" + originalPath;
	t.after(() => {
		process.env.PATH = originalPath;
	});
	for (const workerSession of ["eci", "acs"]) {
		const env = [
			{
				name: "AGENT_INFRA_AGENT_WORKLOAD_PLACEMENT",
				value: JSON.stringify({
					architecture: "amd64",
					legacyUnplaced: "retain-until-lifecycle",
					compute: "acs",
				}),
			},
		];
		const acsPlacement = { compute: "acs", architecture: "amd64" };
		if (workerSession === "acs")
			env.push({
				name: "AGENT_INFRA_SESSION_RUNTIME_PLACEMENT",
				value: JSON.stringify(acsPlacement),
			});
		const worker = {
			kind: "Deployment",
			metadata: { name: "agent-infra-worker" },
			spec: {
				template: { spec: { containers: [{ name: "platform-worker", env }] } },
			},
		};
		await writeFile(job.kubeconfig, JSON.stringify({ items: [worker] }));
		const bytes = JSON.stringify({
			...job,
			sessionRuntimePlacement:
				workerSession === "eci" ? acsPlacement : undefined,
		});
		await writeFile(file, bytes, { mode: 0o600 });
		await assert.rejects(
			preflight.runSingleAgentTemplatePreflight(
				file,
				expected,
				dir,
				createHash("sha256").update(bytes).digest("hex"),
			),
			/PREFLIGHT_ACS_JOB_INVALID/,
		);
	}
});

test("Codex SDK ACS preflight binds both containers and preserves provider annotations", () => {
	const job = {
		...executorJob,
		codexSessionExecutor: undefined,
		transport: "paseo-sdk-pod",
		sessionRuntimePlacement: { architecture: "amd64", compute: "acs" },
	};
	assert.doesNotThrow(() => validateTemplatePreflightJob(job));
	const fixture = executorFixture(job);
	assert.deepEqual(
		fixture.rendered.pod.spec.containers.map((c) => c.name),
		["runtime", "pi-paseo"],
	);
	const hostEnvironment = fixture.rendered.pod.spec.containers[0].env;
	assert.equal(typeof fixture.rendered.attestation, "string");
	const probe = {
		job: {
			...job,
			namespace: "ack-community-m1-4405",
			sessionRuntimePlacement: undefined,
		},
		owner: "trial-test",
		publicKey: "synthetic",
		modelConfig: "{}",
		serviceToken: "synthetic-private-probe-token",
		textOnly: true,
	};
	const trial = renderTemplatePreflightPod(probe);
	assert.equal(trial.attestation, undefined);
	assert.equal(
		trial.pod.spec.containers[0].env.some(
			(e) => e.valueFrom?.secretKeyRef?.key === "attestation",
		),
		false,
	);
	assert.throws(
		() =>
			renderTemplatePreflightPod({
				...probe,
				job: {
					...probe.job,
					sessionRuntimePlacement: job.sessionRuntimePlacement,
				},
			}),
		/PREFLIGHT_TRIAL_JOB_INVALID/,
	);
	assert.equal(
		hostEnvironment.some((entry) => entry.name.includes("CONTAINER_BOUNDARY")),
		false,
	);
	assert.ok(
		hostEnvironment.find(
			(entry) => entry.name === "AGENT_INFRA_RUNTIME_SESSION_SCOPE",
		)?.value,
	);
	assert.ok(
		hostEnvironment.find(
			(entry) => entry.name === "AGENT_INFRA_RUNTIME_SESSION_SCOPE_ATTESTATION",
		)?.valueFrom.secretKeyRef,
	);
	assert.equal(
		fixture.rendered.pod.metadata.annotations[
			"network.alibabacloud.com/enable-network-policy-agent"
		],
		"true",
	);
	fixture.observed.metadata.annotations["alibabacloud.com/instance-id"] =
		"acs-sdk01";
	for (const c of fixture.observed.spec.containers)
		c.resources.requests["ephemeral-storage"] = "30Gi";
	assert.doesNotThrow(fixture.observe);
	fixture.observed.spec.containers[1].resources.requests.cpu = "2";
	assert.throws(fixture.observe, /EXECUTOR_LAYOUT_DRIFT/);
});

test("ECI trial checks the observed provider instance before admitting the model request", () => {
	const pod = {
		metadata: { annotations: {} },
		spec: { nodeName: "virtual-kubelet-example" },
	};
	const observed = () => preflight.observedTrialEciInstance(pod);
	assert.throws(observed, /PREFLIGHT_COMPUTE_DRIFT/);
	pod.metadata.annotations["k8s.aliyun.com/eci-instance-id"] = "eci-example01";
	assert.equal(observed(), "eci-example01");
	pod.metadata.annotations["alibabacloud.com/instance-id"] = "acs-example02";
	assert.throws(observed, /PREFLIGHT_COMPUTE_DRIFT/);
});

test("ACS preflight checks compute identity; the provider storage default is not read", () => {
	const job = {
		...executorJob,
		codexSessionExecutor: undefined,
		transport: "paseo-sdk-pod",
		sessionRuntimePlacement: { architecture: "amd64", compute: "acs" },
	};
	const fixture = executorFixture(job);
	assert.equal(
		fixture.rendered.pod.metadata.labels["alibabacloud.com/acs"],
		"true",
	);
	fixture.observed.metadata.annotations = {
		...fixture.observed.metadata.annotations,
		"alibabacloud.com/instance-id": "acs-synthetic01",
	};
	fixture.observed.spec.containers[0].resources.requests["ephemeral-storage"] =
		"30Gi";
	assert.doesNotThrow(fixture.observe);
	fixture.observed.metadata.annotations["alibabacloud.com/instance-id"] =
		"eci-synthetic01";
	assert.throws(fixture.observe, /PREFLIGHT_COMPUTE_DRIFT/);
	assert.throws(
		() => validateTemplatePreflightJob({ ...job, templateId: "claude" }),
		/PREFLIGHT_TRANSPORT_INVALID/,
	);
});

test("#5507 AC-2 #5476 ACS SDK ephemeral-storage rewrites are not read; CPU and memory still are", () => {
	const acsJob = (request, limit) => ({
		...executorJob,
		codexSessionExecutor: undefined,
		transport: "paseo-sdk-pod",
		sessionRuntimePlacement: { architecture: "amd64", compute: "acs" },
		resources: {
			requests: {
				...executorJob.resources.requests,
				"ephemeral-storage": request,
			},
			limits: { ...executorJob.resources.limits, "ephemeral-storage": limit },
		},
		expectedResourceLimits: {
			...executorJob.expectedResourceLimits,
			"ephemeral-storage": limit,
		},
	});
	// #5476 AC-1: after creation, ACS raises one container's request to the
	// rest of the 30Gi Pod allowance and drops that container's limit.
	const readback = (job, { container = 0, delta = 0 } = {}) => {
		const fixture = executorFixture(job);
		if (job.sessionRuntimePlacement)
			fixture.observed.metadata.annotations = {
				...fixture.observed.metadata.annotations,
				"alibabacloud.com/instance-id": "acs-sdk01",
				"alibabacloud.com/pod-ephemeral-storage": "30Gi",
			};
		const containers = fixture.observed.spec.containers;
		const others = containers.reduce(
			(sum, { resources }, index) =>
				index === container
					? sum
					: sum + Number(resources.requests["ephemeral-storage"]),
			0,
		);
		const resources = containers[container].resources;
		resources.requests["ephemeral-storage"] = String(
			30 * 1024 ** 3 - others + delta,
		);
		delete resources.limits["ephemeral-storage"];
		return fixture;
	};
	const job = acsJob("5Gi", "8Gi");
	assert.doesNotThrow(() => validateTemplatePreflightJob(job));
	const accepted = readback(job);
	assert.equal(
		accepted.rendered.pod.spec.containers[1].resources.requests[
			"ephemeral-storage"
		],
		"2684354560",
	);
	assert.doesNotThrow(accepted.observe);
	assert.deepEqual(accepted.observed.spec.containers[0].resources, {
		requests: {
			...accepted.rendered.pod.spec.containers[0].resources.requests,
			"ephemeral-storage": "29527900160",
		},
		limits: {
			cpu: accepted.rendered.pod.spec.containers[0].resources.limits.cpu,
			memory: accepted.rendered.pod.spec.containers[0].resources.limits.memory,
		},
	});
	const drift = (category) => (error) =>
		error.message === `EXECUTOR_LAYOUT_DRIFT_${category}`;
	for (const options of [{ delta: 1 }, { delta: -1 }, { container: 1 }])
		assert.doesNotThrow(readback(job, options).observe);
	const changedLimit = readback(job);
	changedLimit.observed.spec.containers[0].resources.limits[
		"ephemeral-storage"
	] = "30Gi";
	assert.doesNotThrow(changedLimit.observe);
	const droppedLimit = executorFixture(job);
	droppedLimit.observed.metadata.annotations["alibabacloud.com/instance-id"] =
		"acs-sdk01";
	delete droppedLimit.observed.spec.containers[0].resources.limits[
		"ephemeral-storage"
	];
	assert.doesNotThrow(droppedLimit.observe);
	assert.doesNotThrow(readback(acsJob("40Gi", "48Gi")).observe);
	const changedCpu = readback(job);
	changedCpu.observed.spec.containers[0].resources.requests.cpu = "2";
	assert.throws(changedCpu.observe, drift("CONTAINER_RESOURCES"));
	const changedCompanionMemory = readback(job);
	changedCompanionMemory.observed.spec.containers[1].resources.limits.memory =
		"4Gi";
	assert.throws(changedCompanionMemory.observe, drift("CONTAINER_RESOURCES"));
	const initContainerReadback = readback(job);
	initContainerReadback.observed.spec.initContainers = [
		{ name: "unexpected-init" },
	];
	assert.throws(initContainerReadback.observe, drift("CONTAINERS"));
});

test("template CLI follows the live Worker binding through rollback in the trial namespace", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "ack-template-trial-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const job = {
		...baseJob,
		namespace: "ack-community-m1-4405",
		outputDirectory: join(dir, "output"),
	};
	await mkdir(job.outputDirectory);
	// This negative fixture must stay non-private even under umask 077.
	await chmod(job.outputDirectory, 0o755);
	const path = join(dir, "job.json");
	await writeFile(path, JSON.stringify(job), { mode: 0o600 });
	await writeFile(
		join(dir, "kubectl"),
		'#!/bin/sh\n[ "$5" = get ] && [ "$6" = pods,deployments,replicasets ] || exit 71\ncat "$MOCK_WORKERS"\n',
		{ mode: 0o700 },
	);
	const mock = join(dir, "workers.json");
	const run = (...args) =>
		spawnSync(process.execPath, [script, path, ...args], {
			encoding: "utf8",
			env: {
				...process.env,
				PATH: dir + ":" + process.env.PATH,
				MOCK_WORKERS: mock,
			},
		});
	const pod = (env) => ({
		kind: "Pod",
		spec: { containers: [{ name: "platform-worker", env }] },
		status: { phase: "Running" },
	});
	const active = pod([
		{
			name: "AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE",
			value:
				"ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@" +
				job.imageDigest,
		},
	]);
	const off = pod([]);
	for (const [workers, args, error] of [
		[[active], [], "PREFLIGHT_TRIAL_JOB_INVALID"],
		[[active, off], [], "PREFLIGHT_TRIAL_WORKER_INVALID"],
		[[off], ["--codex-trial"], "PREFLIGHT_TRIAL_WORKER_INVALID"],
		[[off], [], "PREFLIGHT_OUTPUT_NOT_PRIVATE"],
	]) {
		await writeFile(mock, JSON.stringify({ items: workers }));
		const result = run(...args);
		assert.equal(result.status, 1);
		assert.equal(result.stderr, error + "\n");
	}
});

test("normal virtual Codex SDK measurements bind both compute backends to provider identity", () => {
	const job = {
		transport: "paseo-sdk-pod",
		placement: { nodeSelector: { type: "virtual-kubelet" } },
	};
	const eci = { "k8s.aliyun.com/eci-instance-id": "eci-test1" };
	const acs = { "alibabacloud.com/instance-id": "acs-test2" };
	const observed = (j, annotations) =>
		preflight.observedPreflightComputeInstance(j, {
			metadata: { annotations },
		});
	assert.equal(observed(job, eci), "eci-test1");
	assert.throws(() => observed(job, acs), /PREFLIGHT_COMPUTE_DRIFT/);
	assert.throws(() => observed(job, {}), /PREFLIGHT_COMPUTE_DRIFT/);
	const sessionAcs = {
		...job,
		sessionRuntimePlacement: { compute: "acs", architecture: "amd64" },
	};
	assert.equal(observed(sessionAcs, acs), "acs-test2");
	assert.throws(
		() => observed(sessionAcs, { ...acs, ...eci }),
		/PREFLIGHT_COMPUTE_DRIFT/,
	);
	assert.equal(observed({ ...job, transport: undefined }, {}), undefined);
});

test("retained native Codex capacity binds its original ECI instance and rejects other placements", () => {
	const job = {
		...executorJob,
		codexSessionExecutor: undefined,
		retainedNativeEci: true,
		validationContext: {
			sourceCommit: baseJob.sourceCommit,
			clusterUid: "cluster-a",
			namespace: baseJob.namespace,
			namespaceUid: "namespace-a",
			installationId: "installation-a",
		},
	};
	const valid = validateTemplatePreflightJob(job);
	const eci = { "k8s.aliyun.com/eci-instance-id": "eci-test1" };
	const acs = { "alibabacloud.com/instance-id": "acs-test2" };
	const observed = (annotations) =>
		preflight.observedPreflightComputeInstance(valid, {
			metadata: { annotations },
		});
	assert.equal(observed(eci), "eci-test1");
	for (const annotations of [{}, acs, { ...eci, ...acs }])
		assert.throws(() => observed(annotations), /PREFLIGHT_COMPUTE_DRIFT/);
	assert.throws(
		() => preflight.assertAcsTemplatePreflightJob(valid, "eci"),
		/PREFLIGHT_ACS_JOB_INVALID/,
	);
	for (const change of [
		{ transport: "paseo-sdk-pod" },
		{ sessionRuntimePlacement: { compute: "acs", architecture: "amd64" } },
		{ placement: ecsJob.placement },
		{ validationContext: undefined },
		{ codexSessionExecutor: executorPolicy },
		{ retainedNativeEci: false },
	])
		assert.throws(
			() => validateTemplatePreflightJob({ ...job, ...change }),
			/PREFLIGHT_RETAINED_ECI_JOB_INVALID/,
		);
});

test("deployed preflight constructs ACS SDK and original ECI Native jobs from trusted bindings", () => {
	const imageReference = (digest) =>
		`ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@${digest}`;
	const native = {
		templateId: "codex",
		driver: "codex",
		protocol: "openai-responses-v1",
		imageDigest: baseJob.imageDigest,
	};
	const sdk = {
		...native,
		imageDigest: `sha256:${"d".repeat(64)}`,
		transport: "paseo-sdk-pod",
	};
	const make = (compute, target, { jobInput = {}, ...overrides } = {}) => {
		const job = {
			...executorJob,
			codexSessionExecutor: undefined,
			imageDigest: target.imageDigest,
			imageReference: imageReference(target.imageDigest),
			sessionRuntimePlacement:
				compute?.session === "acs"
					? { compute: "acs", architecture: "amd64" }
					: undefined,
			validationContext: {
				sourceCommit: baseJob.sourceCommit,
				clusterUid: "cluster-a",
				namespace: baseJob.namespace,
				namespaceUid: "namespace-a",
				installationId: "installation-a",
			},
			...jobInput,
		};
		return preflight.prepareDeployedTemplatePreflightJob({
			job,
			compute,
			releaseBinding: sdk,
			workerBindings: [sdk, native],
			trustedPolicy: preflight.projectTemplatePreflightWorkerPolicy(job),
			...overrides,
		});
	};
	const mixed = { agent: "eci", session: "acs" };
	assert.throws(
		() => make(mixed, native, { trustedPolicy: undefined }),
		/PREFLIGHT_RESOURCE_POLICY_DRIFT/,
	);
	for (const change of [
		{ driver: "claude" },
		{ protocol: "anthropic-messages-v1" },
		{ driver: undefined },
	]) {
		assert.throws(
			() =>
				make(mixed, native, {
					workerBindings: [sdk, { ...native, ...change }],
				}),
			/PREFLIGHT_TEMPLATE_BINDING_INVALID/,
		);
		assert.throws(
			() => make(mixed, sdk, { releaseBinding: { ...sdk, ...change } }),
			/PREFLIGHT_TEMPLATE_BINDING_INVALID/,
		);
	}
	const selectedSdk = make(mixed, sdk);
	const selectedNative = make(mixed, native);
	const cachedNative = preflight.selectDeployedTemplatePreflightPolicy({
		templateId: native.templateId,
		imageDigest: native.imageDigest,
		compute: mixed,
		releaseBinding: sdk,
		workerBindings: [native, sdk],
		policy: selectedSdk.job,
	});
	assert.equal(
		cachedNative.resourceConfigurationHash,
		selectedNative.resourceConfigurationHash,
	);
	assert.equal(selectedSdk.job.transport, "paseo-sdk-pod");
	assert.equal(selectedSdk.job.sessionRuntimePlacement.compute, "acs");
	assert.equal(selectedNative.job.retainedNativeEci, true);
	assert.equal(selectedNative.job.transport, undefined);
	assert.equal(selectedNative.job.sessionRuntimePlacement, undefined);
	const render = (job) =>
		renderTemplatePreflightPod({
			job,
			owner: "mixed-compute-test",
			publicKey: "synthetic",
			modelConfig: "{}",
			serviceToken: "synthetic-private-probe-token",
		}).pod;
	const sdkPod = render(selectedSdk.job);
	const nativePod = render(selectedNative.job);
	assert.equal(sdkPod.metadata.labels["alibabacloud.com/acs"], "true");
	assert.equal(nativePod.metadata.labels["alibabacloud.com/acs"], undefined);
	assert.deepEqual(
		sdkPod.spec.containers.map(({ name }) => name),
		["runtime", "pi-paseo"],
	);
	assert.deepEqual(
		nativePod.spec.containers.map(({ name }) => name),
		["runtime"],
	);
	assert.throws(
		() =>
			preflight.assertAcsTemplatePreflightJob(
				{
					...selectedNative.job,
					sessionRuntimePlacement: selectedSdk.job.sessionRuntimePlacement,
				},
				"acs",
			),
		/PREFLIGHT_ACS_JOB_INVALID/,
	);
	assert.notEqual(
		selectedNative.resourceConfigurationHash,
		selectedSdk.resourceConfigurationHash,
	);
	assert.equal(
		selectedNative.resourceConfigurationHash,
		make(undefined, native).resourceConfigurationHash,
	);
	assert.equal(
		selectedNative.resourceConfigurationHash,
		make({ agent: "acs", session: "eci" }, native).resourceConfigurationHash,
	);
	assert.equal(
		make({ agent: "acs", session: "eci" }, sdk).job.sessionRuntimePlacement,
		undefined,
	);
	assert.throws(
		() => make(mixed, native, { releaseBinding: native }),
		/PREFLIGHT_ACS_JOB_INVALID/,
	);
	for (const jobInput of [
		{ retainedNativeEci: true },
		{ transport: "paseo-sdk-pod" },
	])
		assert.throws(
			() => make(mixed, native, { jobInput }),
			/PREFLIGHT_TEMPLATE_BINDING_INVALID/,
		);
	assert.throws(
		() => make(mixed, sdk, { jobInput: { sourceCommit: "c".repeat(40) } }),
		/PREFLIGHT_TARGET_INVALID/,
	);
	const claude = {
		...native,
		templateId: "claude",
		driver: "claude",
		protocol: "anthropic-messages-v1",
		transport: "paseo-sdk-pod",
	};
	assert.throws(
		() =>
			make(mixed, claude, {
				jobInput: {
					templateId: "claude",
					driver: "claude",
					protocol: "anthropic-messages-v1",
				},
				releaseBinding: claude,
				workerBindings: [claude],
			}),
		/PREFLIGHT_ACS_JOB_INVALID/,
	);
	assert.throws(
		() => make(mixed, native, { workerBindings: [sdk] }),
		/PREFLIGHT_TEMPLATE_BINDING_INVALID/,
	);
	assert.throws(
		() =>
			make(mixed, sdk, { releaseBinding: { ...sdk, transport: undefined } }),
		/PREFLIGHT_TEMPLATE_TRANSPORT_MISMATCH/,
	);
});

test("standalone preflight refuses a job that claims retained Native identity by itself", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "ack-retained-cli-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const path = join(dir, "job.json");
	const job = {
		...executorJob,
		namespace: baseJob.namespace,
		outputDirectory: join(dir, "must-stay-absent"),
		codexSessionExecutor: undefined,
		retainedNativeEci: true,
		validationContext: {
			sourceCommit: baseJob.sourceCommit,
			clusterUid: "cluster-a",
			namespace: baseJob.namespace,
			namespaceUid: "namespace-a",
			installationId: "installation-a",
		},
	};
	await writeFile(path, JSON.stringify(job), { mode: 0o600 });
	const result = spawnSync(process.execPath, [script, path], {
		encoding: "utf8",
		env: { ...process.env, PATH: dir },
	});
	assert.equal(result.status, 1);
	assert.equal(result.stderr, "PREFLIGHT_TEMPLATE_BINDING_INVALID\n");
	assert.deepEqual(await readdir(dir), ["job.json"]);
});

test("standalone retained preflight binds the installed API release and Worker template before measuring", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "ack-retained-installed-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const placement = { compute: "acs", architecture: "amd64" };
	const target = {
		sourceCommit: baseJob.sourceCommit,
		clusterUid: "cluster-a",
		namespace: baseJob.namespace,
		namespaceUid: "namespace-a",
		installationId: "installation-a",
	};
	const native = {
		templateId: "codex",
		driver: "codex",
		protocol: "openai-responses-v1",
		imageDigest: baseJob.imageDigest,
	};
	const sdk = {
		...native,
		imageDigest: `sha256:${"d".repeat(64)}`,
		transport: "paseo-sdk-pod",
	};
	const path = join(dir, "job.json");
	const grantPrivateKeyFile = join(dir, "wrong-key-permissions");
	const outputDirectory = join(dir, "output");
	const job = {
		...executorJob,
		resources: {
			...executorJob.resources,
			requests: {
				...executorJob.resources.requests,
				"ephemeral-storage": "1Gi",
			},
		},
		codexSessionExecutor: undefined,
		validationContext: target,
		outputDirectory,
		grantPrivateKeyFile,
	};
	await writeFile(path, JSON.stringify(job), { mode: 0o600 });
	await writeFile(grantPrivateKeyFile, "synthetic");
	await chmod(grantPrivateKeyFile, 0o644);
	const revision = "agent-infra.agora.io/runtime-inputs-hash";
	const data = {
		"configuration.mjs": Buffer.from("synthetic configuration").toString(
			"base64",
		),
	};
	const adoptedRevision = createHash("sha256")
		.update(JSON.stringify(Object.entries(data)))
		.digest("hex");
	const configurationHash = createHash("sha256")
		.update(Buffer.from(data["configuration.mjs"], "base64"))
		.digest("hex");
	const pods = Object.fromEntries(
		["api", "worker"].map((component) => {
			const api = component === "api";
			const mounts = [
				{
					name: "config",
					...(api
						? { mountPath: "/app/dist" }
						: {
								mountPath: "/app/dist/configuration.mjs",
								subPath: "configuration.mjs",
							}),
					readOnly: true,
				},
			];
			const name = `platform-${component}`;
			const env = api
				? [
						{
							name: "PLATFORM_API_CONFIGURATION_MODULE",
							value: "file:///app/dist/configuration.mjs",
						},
					]
				: [
						{
							name: "PLATFORM_WORKER_DEPLOYMENT_MODULE",
							value: "file:///app/dist/deployment.mjs",
						},
						{
							name: "AGENT_INFRA_AGENT_WORKLOAD_PLACEMENT",
							value: JSON.stringify({
								architecture: "amd64",
								legacyUnplaced: "retain-until-lifecycle",
							}),
						},
						{
							name: "AGENT_INFRA_SESSION_RUNTIME_PLACEMENT",
							value: JSON.stringify(placement),
						},
					];
			return [
				component,
				{
					metadata: {
						name,
						uid: name,
						namespace: job.namespace,
						resourceVersion: "1",
						annotations: { [revision]: adoptedRevision },
						ownerReferences: [
							{ kind: "ReplicaSet", controller: true, name, uid: `${name}-rs` },
						],
					},
					status: {
						startTime: "2026-01-02T00:00:00Z",
						containerStatuses: [{ name, ready: true }],
					},
					spec: {
						containers: [{ name, env, volumeMounts: mounts }],
						volumes: [{ name: "config", secret: { secretName: name } }],
					},
				},
			];
		}),
	);
	await writeFile(
		join(dir, "kubectl"),
		`#!${process.execPath}
const state = JSON.parse(process.env.MOCK_INPUTS);
const args = process.argv.slice(6);
const requestTimeout = args[0] === "--request-timeout=15s";
if (requestTimeout) args.shift();
const [operation, kind, name, selector] = args;
const component = (operation === "exec" ? kind : name ?? kind).includes("worker") ? "worker" : "api";
const pod = state.pods[component];
let value;
if (operation === "exec") {
	const separator = args.indexOf("--");
	if (!requestTimeout || separator < 0 || args.slice(separator + 1).some(arg => arg.startsWith("--request-timeout"))) process.exit(92);
	value = { configurationHash: state.staleProjection && component === "api" ? state.updatedHash : state.configurationHash,
		input: component === "api" ? state.api : state.worker };
} else if (operation === "get") {
	if (kind === "namespace") value = { metadata: name === "kube-system" ? { uid: state.target.clusterUid } : {
		name, uid: state.target.namespaceUid, labels: { "agent-infra.agora.io/bootstrap-id": state.target.installationId },
	} };
	else if (kind === "deployment") value = { metadata: { uid: component, generation: 1, resourceVersion: "1" }, status: {
		observedGeneration: 1, replicas: 1, updatedReplicas: 1, readyReplicas: 1,
	}, spec: { template: { metadata: { annotations: pod.metadata.annotations }, spec: pod.spec } } };
	else if (kind === "pods") value = { items: [state.pods[selector.endsWith("worker") ? "worker" : "api"]] };
	else if (kind === "replicaset") value = { metadata: { uid: pod.metadata.uid + "-rs",
		ownerReferences: [{ kind: "Deployment", controller: true, uid: component }] },
		spec: { template: { metadata: { annotations: pod.metadata.annotations } } } };
	else if (kind === "secret") value = { metadata: { name, uid: name + "-secret", resourceVersion: "1", namespace: pod.metadata.namespace,
		creationTimestamp: "2026-01-01T00:00:00Z", managedFields: [{ time: "2026-01-01T00:00:00Z" }],
		labels: { "agent-infra.agora.io/bootstrap-id": state.target.installationId } },
		immutable: state.immutable, type: "Opaque", data: state.staleProjection && component === "api" ? { "configuration.mjs": "bmV3" } : state.data };
	else if (kind === "pod") value = pod;
}
if (!value) process.exit(91);
console.log(JSON.stringify(value));`,
		{ mode: 0o700 },
	);

	const run = (
		release,
		workerBindings,
		{
			staleProjection = false,
			policyOverride = {},
			immutable = false,
			apiStartPinned = true,
		} = {},
	) => {
		const mountedPods = structuredClone(pods);
		if (apiStartPinned)
			mountedPods.api.spec.containers[0].volumeMounts[0] = {
				name: "config",
				mountPath: "/app/dist/configuration.mjs",
				subPath: "configuration.mjs",
				readOnly: true,
			};
		if (immutable) {
			const suffix = createHash("sha256")
				.update(JSON.stringify(data))
				.digest("hex")
				.slice(0, 10);
			for (const pod of Object.values(mountedPods)) {
				pod.spec.volumes[0].secret.secretName += `-${suffix}`;
				delete pod.metadata.annotations;
			}
		}
		return spawnSync(
			process.execPath,
			[script, path, "--retained-native-eci"],
			{
				encoding: "utf8",
				env: {
					...process.env,
					PATH: dir,
					MOCK_INPUTS: JSON.stringify({
						target,
						pods: mountedPods,
						data,
						configurationHash,
						updatedHash: createHash("sha256").update("new").digest("hex"),
						staleProjection,
						immutable,
						api: [
							{
								imageDigest: release.imageDigest,
								modelBinding: release,
								validationContext: target,
							},
						],
						worker: {
							workerBindings,
							policy: {
								...job,
								sessionRuntimePlacement: placement,
								...policyOverride,
							},
						},
					}),
				},
			},
		);
	};
	for (const [release, bindings, expected] of [
		[sdk, [sdk], "PREFLIGHT_TEMPLATE_BINDING_INVALID"],
		[
			sdk,
			[sdk, { ...native, driver: "claude" }],
			"PREFLIGHT_TEMPLATE_BINDING_INVALID",
		],
		[native, [sdk, native], "PREFLIGHT_ACS_JOB_INVALID"],
		[sdk, [sdk, native], "GRANT_KEY_FILE_INVALID"],
	]) {
		const result = run(release, bindings);
		assert.equal(result.status, 1);
		assert.equal(result.stderr, `${expected}\n`);
	}
	assert.equal(
		run(sdk, [sdk, native], { immutable: true }).stderr,
		"GRANT_KEY_FILE_INVALID\n",
	);
	assert.equal(
		run(sdk, [sdk, native], { staleProjection: true }).stderr,
		"PREFLIGHT_DEPLOYED_BINDINGS_UNAVAILABLE\n",
	);
	assert.equal(
		run(sdk, [sdk, native], { apiStartPinned: false }).stderr,
		"PREFLIGHT_DEPLOYED_BINDINGS_UNAVAILABLE\n",
	);
	for (const policyOverride of [
		{
			resources: {
				...job.resources,
				requests: { ...job.resources.requests, "ephemeral-storage": "2Gi" },
			},
		},
		{ storageSize: "2Gi" },
		{ storageClassName: "other-disk" },
	]) {
		assert.equal(
			run(sdk, [sdk, native], { policyOverride }).stderr,
			"PREFLIGHT_RESOURCE_POLICY_DRIFT\n",
		);
	}
});

test("the named p3 stdio preflight gives only the provider its private Session mount", () => {
	const namespace = "agent-infra-preview-p3";
	const uid = "12345678-abcd-1234-abcd-123456abcdef";
	for (const templateId of ["codex", "claude", "opencode", "pi"]) {
		const job = {
			...baseJob,
			namespace,
			templateId,
			driver: templateId === "opencode" ? "acp" : templateId,
			protocol:
				templateId === "codex"
					? "openai-responses-v1"
					: "anthropic-messages-v1",
			transport: "paseo-sdk-pod",
			resourceProfileRef: "p3",
			storageClassName: "disk",
			storageSize: "20Gi",
			modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
			dnsEgress: [{ ip: "192.0.2.2" }],
			validationContext: {
				sourceCommit: baseJob.sourceCommit,
				clusterUid: uid,
				namespace,
				namespaceUid: uid,
				installationId: uid,
			},
			paseoStdioCandidate: {
				provider: templateId,
				validUntil: Date.now() + 60_000,
				sha256: "a".repeat(64),
				sourceCommit: baseJob.sourceCommit,
			},
		};
		const input = {
			job,
			owner: "p3-stdio-fixture",
			publicKey: "fixture",
			modelConfig: "{}",
			serviceToken: "fixture",
		};
		const { pod, networkPolicy } = renderTemplatePreflightPod(input);
		const [host, provider] = pod.spec.containers;
		assert.ok(networkPolicy);
		assert.equal(pod.spec.shareProcessNamespace, false);
		assert.equal(pod.spec.automountServiceAccountToken, false);
		assert.deepEqual(
			pod.spec.volumes.find((volume) => volume.name === "paseo-stdio"),
			{ name: "paseo-stdio", emptyDir: { medium: "Memory", sizeLimit: "1Mi" } },
		);
		assert.equal(
			host.volumeMounts.some((mount) => mount.name === "paseo-stdio"),
			false,
		);
		assert.deepEqual(
			provider.volumeMounts.find((mount) => mount.name === "paseo-stdio"),
			{
				name: "paseo-stdio",
				mountPath: "/run/paseo-stdio",
				subPath: "session",
			},
		);
		assert.equal(pod.spec.initContainers[0].name, "paseo-stdio-init");
		assert.equal(pod.spec.initContainers[0].image, job.imageReference);
		assert.equal(pod.spec.initContainers[0].securityContext.runAsUser, 1000);
		const normal = renderTemplatePreflightPod({
			...input,
			job: { ...job, paseoStdioCandidate: undefined },
		}).pod;
		assert.equal(
			normal.spec.volumes.some((volume) => volume.name === "paseo-stdio"),
			false,
		);
		for (const invalid of [
			{
				...job,
				namespace: "agent-infra",
				validationContext: {
					...job.validationContext,
					namespace: "agent-infra",
				},
			},
			{
				...job,
				paseoStdioCandidate: {
					...job.paseoStdioCandidate,
					sourceCommit: "f".repeat(40),
				},
			},
			{
				...job,
				paseoStdioCandidate: { ...job.paseoStdioCandidate, validUntil: 1 },
			},
			{ ...job, transport: undefined },
		])
			assert.throws(
				() => renderTemplatePreflightPod({ ...input, job: invalid }),
				/PREFLIGHT_STDIO_CANDIDATE_INVALID/u,
			);
	}
});
