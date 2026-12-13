import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	chmod,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { prepareTemplatePreflight } from "../deploy/ack/prepare-template-preflight.ts";
import { workloadResourceConfigurationHashV1 } from "../packages/platform-core/src/workload-resource-configuration.ts";

const sourceSha = "a".repeat(40);
const namespace = "test-ack";

async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), "ack-preflight-prepare-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const evidence = join(root, "evidence");
	await mkdir(evidence, { mode: 0o700 });
	const save = async (file, value) => {
		await writeFile(
			file,
			typeof value === "string" ? value : JSON.stringify(value),
			{ mode: 0o600 },
		);
		return file;
	};
	const material = await save(
		join(root, "private-material"),
		"private-material-not-for-logs",
	);
	const worktree = join(root, "current-worktree");
	const manifest = {
		schemaVersion: 1,
		commitSha: sourceSha,
		platform: "linux/amd64",
		images: {},
	};
	const jobs = [];
	for (const [index, [templateId, driver]] of [
		["codex", "codex"],
		["claude", "claude"],
		["opencode", "acp"],
		["pi", "pi"],
	].entries()) {
		const image = {
			repository: `registry.example.test/${templateId}`,
			digest: `sha256:${String(index + 1).repeat(64)}`,
		};
		manifest.images[templateId] = image;
		const file = join(root, `${templateId}.json`);
		await save(file, {
			schemaVersion: 1,
			scope: "isolated-template-real-model",
			kubeconfig: material,
			namespace,
			sourceCommit: sourceSha,
			templateId,
			driver,
			protocol:
				templateId === "codex"
					? "openai-responses-v1"
					: "anthropic-messages-v1",
			operatorApprovalRef: "authorized-deploy",
			worktree: join(root, "obsolete-worktree"),
			outputDirectory: join(root, "old-output"),
			imageReference: `${image.repository}@${image.digest}`,
			imageDigest: image.digest,
			modelId: "test-model",
			modelOptionId: "test:model",
			reasoningLevel: "high",
			configurationRevision: "rev-1",
			runtimeConfigVersion: "v1",
			approvedRelayOrigin: "https://relay.example.test",
			grantPrivateKeyFile: material,
			runtimeServiceTokenFile: material,
			relayKeyFile: material,
			expectedResourceLimits: { cpu: "1", memory: "2Gi" },
			resourceProfileRef: "native-fixture",
			storageClassName: "disk",
			storageSize: "20Gi",
			modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
			dnsEgress: [{ ip: "192.0.2.2" }],
			placement: { nodeSelector: { type: "virtual-kubelet" } },
		});
		jobs.push(file);
	}
	const list = await save(join(root, "jobs.json"), { schemaVersion: 1, jobs });
	const manifestFile = await save(join(root, "manifest.json"), manifest);
	const run = () =>
		prepareTemplatePreflight(
			list,
			manifestFile,
			evidence,
			worktree,
			sourceSha,
			material,
			namespace,
		);
	return {
		root,
		evidence,
		worktree,
		jobs,
		list,
		manifest,
		manifestFile,
		material,
		save,
		run,
	};
}

test("the scoped preview prepares one Claude Paseo job for the original installation and digest", async (t) => {
	const f = await fixture(t);
	const jobFile = f.jobs[1];
	const job = JSON.parse(await readFile(jobFile));
	const context = {
		sourceCommit: sourceSha,
		namespace: "agent-infra-preview-p2",
		clusterUid: "cluster-uid",
		namespaceUid: "namespace-uid",
		installationId: "installation-uid",
	};
	const bootstrap = await f.save(join(f.root, "target.json"), context);
	await f.save(f.list, { schemaVersion: 1, jobs: [jobFile] });
	const candidate = {
		namespaceUid: context.namespaceUid,
		imageDigest: job.imageDigest,
	};
	const run = () =>
		prepareTemplatePreflight(
			f.list,
			f.manifestFile,
			f.evidence,
			f.worktree,
			sourceSha,
			f.material,
			context.namespace,
			bootstrap,
			undefined,
			undefined,
			undefined,
			candidate,
		);
	await f.save(jobFile, {
		...job,
		namespace: context.namespace,
		validationContext: context,
	});
	await assert.rejects(run(), /PREFLIGHT_JOB_BINDING_INVALID/);
	await f.save(jobFile, {
		...job,
		namespace: context.namespace,
		validationContext: context,
		transport: "paseo-sdk-pod",
	});
	const [path] = await run();
	const prepared = JSON.parse(await readFile(path));
	assert.equal(prepared.transport, "paseo-sdk-pod");
	assert.equal(prepared.imageDigest, candidate.imageDigest);
	assert.deepEqual(prepared.validationContext, context);
});

test("each preflight run has fresh checkpoints and receipts while source jobs and earlier evidence remain intact", async (t) => {
	const f = await fixture(t);
	const original = await Promise.all(f.jobs.map((p) => readFile(p)));
	const first = await f.run();
	for (const file of first) {
		const job = JSON.parse(await readFile(file));
		assert.equal(job.worktree, f.worktree);
		assert.equal((await lstat(file)).mode & 0o777, 0o600);
		assert.equal((await lstat(dirname(file))).mode & 0o777, 0o700);
		await mkdir(job.outputDirectory, { mode: 0o700 });
		await f.save(join(job.outputDirectory, "in-flight.json"), {
			executionId: "old-execution",
		});
		await f.save(join(job.outputDirectory, "runtime-capacity.receipt.json"), {
			previousRun: true,
		});
	}
	const second = await f.run();
	assert.notEqual(dirname(first[0]), dirname(second[0]));
	for (const [i, file] of second.entries()) {
		const job = JSON.parse(await readFile(file));
		const prior = JSON.parse(await readFile(first[i]));
		assert.notEqual(job.outputDirectory, prior.outputDirectory);
		await assert.rejects(lstat(job.outputDirectory), { code: "ENOENT" });
		assert.deepEqual(
			JSON.parse(await readFile(join(prior.outputDirectory, "in-flight.json"))),
			{ executionId: "old-execution" },
		);
		assert.deepEqual(await readFile(f.jobs[i]), original[i]);
		assert.equal(job.imageReference, prior.imageReference);
		assert.equal(job.relayKeyFile, f.material);
	}
});

for (const scenario of [
	"wrong-source",
	"wrong-digest",
	"duplicate-template",
	"missing-template",
	"wrong-target",
	"wrong-driver",
	"malformed-job",
	"public-input",
	"symlink-input",
	"public-output",
	"git-output",
	"private-material-missing",
]) {
	test(`preflight preparation rejects ${scenario} before preparing any run`, async (t) => {
		const f = await fixture(t);
		const job = JSON.parse(await readFile(f.jobs[3]));
		if (scenario === "wrong-source") job.sourceCommit = "b".repeat(40);
		if (scenario === "wrong-digest")
			job.imageDigest = `sha256:${"b".repeat(64)}`;
		if (scenario === "duplicate-template") job.templateId = "codex";
		if (scenario === "wrong-target") job.namespace = "another-namespace";
		if (scenario === "wrong-driver") job.driver = "codex";
		if (scenario === "private-material-missing")
			job.relayKeyFile = join(f.root, "absent");
		await f.save(f.jobs[3], job);
		if (scenario === "missing-template")
			await f.save(f.list, { schemaVersion: 1, jobs: f.jobs.slice(1) });
		if (scenario === "malformed-job")
			await f.save(f.jobs[3], "invalid private-material-not-for-logs");
		if (scenario === "public-input") await chmod(f.jobs[3], 0o644);
		if (scenario === "public-output") await chmod(f.evidence, 0o755);
		if (scenario === "symlink-input") {
			await rm(f.jobs[3]);
			await symlink(f.jobs[0], f.jobs[3]);
		}
		if (scenario === "git-output") execFileSync("git", ["init", "-q", f.root]);
		await assert.rejects(f.run());
		assert.deepEqual(await readdir(f.evidence), []);
	});
}

test("preflight rejects a service token containing an internal newline", async (t) => {
	const f = await fixture(t);
	const file = f.jobs[0];
	const job = JSON.parse(await readFile(file));
	job.runtimeServiceTokenFile = await f.save(
		join(f.root, "service-token"),
		"opaque-test\ntoken",
	);
	await f.save(file, job);
	await assert.rejects(f.run(), { message: "SERVICE_TOKEN_INVALID" });
	assert.deepEqual(await readdir(f.evidence), []);
});

test("preflight CLI errors do not expose malformed private input", async (t) => {
	const f = await fixture(t);
	await f.save(f.jobs[0], "private-material-not-for-logs: invalid JSON");
	const result = spawnSync(
		process.execPath,
		[
			"deploy/ack/prepare-template-preflight.ts",
			f.list,
			f.manifestFile,
			f.evidence,
			f.worktree,
		],
		{
			encoding: "utf8",
			env: {
				...process.env,
				ACK_SOURCE_SHA: sourceSha,
				ACK_NAMESPACE: namespace,
				ACK_KUBECONFIG: f.material,
			},
		},
	);
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.equal(result.stderr.trim(), "ACK_PREFLIGHT_PREPARATION_FAILED");
});

async function executorJobs(f) {
	const codex = f.manifest.images.codex;
	codex.repository =
		"ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex";
	await f.save(f.manifestFile, f.manifest);
	for (const file of f.jobs) {
		const job = JSON.parse(await readFile(file));
		if (job.templateId === "codex")
			job.imageReference = `${codex.repository}@${codex.digest}`;
		Object.assign(job, {
			resourceProfileRef: "small",
			modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
			dnsEgress: [
				{ namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
			],
			resources: {
				requests: { cpu: "100m", memory: "128Mi" },
				limits: job.expectedResourceLimits,
			},
			storageSize: "20Gi",
			storageClassName: "test-essd",
			codexSessionExecutor: {
				resources: {
					requests: { cpu: "250m", memory: "256Mi" },
					limits: { cpu: "1", memory: "512Mi" },
				},
				placement: { architecture: "amd64" },
			},
			placement: {
				nodeSelector: {
					type: "virtual-kubelet",
					"kubernetes.io/arch": "amd64",
				},
				tolerations: [
					{
						key: "virtual-kubelet.io/provider",
						operator: "Equal",
						value: "alibabacloud",
						effect: "NoSchedule",
					},
				],
			},
		});
		await f.save(file, job);
	}
}

async function inheritedJobs(f) {
	await executorJobs(f);
	for (const file of f.jobs) {
		const job = JSON.parse(await readFile(file));
		job.resources.requests["ephemeral-storage"] = "256Mi";
		job.resources.limits["ephemeral-storage"] = "1Gi";
		job.expectedResourceLimits = job.resources.limits;
		delete job.placement;
		delete job.codexSessionExecutor.placement;
		job.expectedNodePrefix = "cn-hangzhou.10.0.1.219";
		await f.save(file, job);
	}
}

test("preparation retains complete control resources and inherited scheduling for all four templates", async (t) => {
	const f = await fixture(t);
	await inheritedJobs(f);
	for (const file of await f.run()) {
		const job = JSON.parse(await readFile(file));
		assert.equal(job.resources.requests["ephemeral-storage"], "256Mi");
		assert.equal(job.resources.limits["ephemeral-storage"], "1Gi");
		assert.deepEqual(job.expectedResourceLimits, job.resources.limits);
		assert.equal(job.placement, undefined);
		assert.equal(job.codexSessionExecutor.placement, undefined);
	}
});

test("preparation rejects an ECI job in the inherited target tuple", async (t) => {
	const f = await fixture(t);
	await inheritedJobs(f);
	const job = JSON.parse(await readFile(f.jobs[1]));
	job.placement = { nodeSelector: { type: "virtual-kubelet" } };
	await f.save(f.jobs[1], job);
	await assert.rejects(f.run(), /PREFLIGHT_CAPACITY_POLICY_DRIFT/u);
	assert.deepEqual(await readdir(f.evidence), []);
});

for (const level of ["requests", "limits"])
	test(`preparation rejects ${level} ephemeral drift even under the same portable hash`, async (t) => {
		const f = await fixture(t);
		await inheritedJobs(f);
		const baseline = JSON.parse(await readFile(f.jobs[0]));
		const job = JSON.parse(await readFile(f.jobs[1]));
		job.resources[level]["ephemeral-storage"] =
			level === "requests" ? "512Mi" : "2Gi";
		job.expectedResourceLimits = job.resources.limits;
		assert.equal(
			workloadResourceConfigurationHashV1(job),
			workloadResourceConfigurationHashV1(baseline),
		);
		await f.save(f.jobs[1], job);
		await assert.rejects(f.run(), /PREFLIGHT_CAPACITY_POLICY_DRIFT/u);
		assert.deepEqual(await readdir(f.evidence), []);
	});

test("preparation preserves one shared executor deployment policy across all template jobs", async (t) => {
	const f = await fixture(t);
	await executorJobs(f);
	const files = await f.run();
	assert.equal(files.length, 4);
	for (const file of files) {
		const job = JSON.parse(await readFile(file));
		assert.equal(job.resourceProfileRef, "small");
		assert.equal(job.storageClassName, "test-essd");
		assert.equal(job.codexSessionExecutor.placement.architecture, "amd64");
	}
});
for (const change of [
	"resources",
	"executor",
	"storage",
	"class",
	"missing policy",
])
	test(`preparation rejects mixed template capacity ${change} before creating run files`, async (t) => {
		const f = await fixture(t);
		await executorJobs(f);
		const job = JSON.parse(await readFile(f.jobs[1]));
		if (change === "resources") job.resources.requests.cpu = "200m";
		if (change === "executor") job.codexSessionExecutor.tmpSizeLimit = "64Mi";
		if (change === "storage") job.storageSize = "40Gi";
		if (change === "class") job.storageClassName = "foreign";
		if (change === "missing policy") {
			for (const key of [
				"resourceProfileRef",
				"resources",
				"codexSessionExecutor",
				"storageSize",
				"storageClassName",
				"modelEgress",
				"dnsEgress",
			])
				delete job[key];
		}
		await f.save(f.jobs[1], job);
		await assert.rejects(f.run(), /PREFLIGHT_CAPACITY_POLICY_DRIFT/u);
		assert.deepEqual(await readdir(f.evidence), []);
	});

test("explicit 4405 trial prepares only the approved ECI Codex SDK job", async (t) => {
	const f = await fixture(t);
	await executorJobs(f);
	const job = JSON.parse(await readFile(f.jobs[0]));
	delete job.codexSessionExecutor;
	const context = {
		sourceCommit: sourceSha,
		namespace: "ack-community-m1-4405",
		clusterUid: "cluster-uid",
		namespaceUid: "namespace-uid",
		installationId: "11111111-1111-4111-8111-111111111111",
	};
	Object.assign(job, {
		namespace: context.namespace,
		transport: "paseo-sdk-pod",
		validationContext: context,
	});
	await f.save(f.jobs[0], job);
	await f.save(f.list, { schemaVersion: 1, jobs: [f.jobs[0]] });
	const bootstrap = await f.save(join(f.root, "bootstrap.json"), {
		...context,
		namespaceUid: undefined,
	});
	const trusted = await f.save(join(f.root, "trusted-target.json"), context);
	const cacheReceipt = await f.save(join(f.root, "image-cache.ready.json"), {
		schemaVersion: 1,
		kind: "ack-image-cache",
		status: "ready",
		sourceSha,
		platform: "linux/amd64",
		caches: [{ id: "imc-trial", images: [job.imageReference] }],
	});
	const run = () =>
		prepareTemplatePreflight(
			f.list,
			f.manifestFile,
			f.evidence,
			f.worktree,
			sourceSha,
			f.material,
			context.namespace,
			bootstrap,
			{ trustedTrialTarget: trusted },
			undefined,
			cacheReceipt,
		);
	const files = await run();
	assert.equal(files.length, 1);
	assert.equal(JSON.parse(await readFile(files[0])).transport, "paseo-sdk-pod");
	assert.equal(JSON.parse(await readFile(files[0])).imageCacheId, "imc-trial");
	await f.save(trusted, { ...context, namespaceUid: "other-uid" });
	await assert.rejects(run(), /PREFLIGHT_TARGET_INVALID/u);
	await f.save(trusted, context);
	await f.save(f.jobs[0], {
		...job,
		sessionRuntimePlacement: { architecture: "amd64", compute: "acs" },
	});
	await assert.rejects(run(), /PREFLIGHT_TRIAL_JOB_INVALID/u);
	await f.save(f.jobs[0], { ...job, transport: undefined });
	await assert.rejects(run(), /PREFLIGHT_TRIAL_JOB_INVALID/u);
});

test("Helm qualifies only SDK Codex for the selected ACS Agent or Session", async (t) => {
	const f = await fixture(t);
	await executorJobs(f);
	const job = JSON.parse(await readFile(f.jobs[0]));
	delete job.codexSessionExecutor;
	const context = {
		sourceCommit: sourceSha,
		namespace,
		namespaceUid: "ns-uid",
		clusterUid: "cluster-uid",
		installationId: "11111111-1111-4111-8111-111111111111",
	};
	const bootstrap = await f.save(join(f.root, "bootstrap.json"), context);
	const render = (agent, session, ...additionalValues) =>
		execFileSync(
			"helm",
			[
				"template",
				"ack",
				"deploy/ack/chart",
				"--namespace",
				namespace,
				"--kube-version",
				"1.36.0",
				"--set",
				"agentWorkloadScheduling.enabled=true",
				"--set",
				"agentWorkloadScheduling.compute=" + agent,
				"--set",
				"sessionRuntimeScheduling.enabled=true",
				"--set",
				"sessionRuntimeScheduling.compute=" + session,
				...additionalValues,
			],
			{ encoding: "utf8" },
		);
	const prepare = (rendered) =>
		prepareTemplatePreflight(
			f.list,
			f.manifestFile,
			f.evidence,
			f.worktree,
			sourceSha,
			f.material,
			namespace,
			bootstrap,
			undefined,
			rendered,
		);
	await f.save(f.list, { schemaVersion: 1, jobs: [f.jobs[0]] });
	for (const [agent, session] of [
		["eci", "acs"],
		["acs", "eci"],
		["acs", "acs"],
	]) {
		const selected = {
			...job,
			validationContext: context,
			transport: "paseo-sdk-pod",
			sessionRuntimePlacement:
				session === "acs"
					? { compute: "acs", architecture: "amd64" }
					: undefined,
		};
		await f.save(f.jobs[0], selected);
		if (agent === "acs" && session === "eci") {
			await assert.rejects(
				prepare(
					render(
						agent,
						session,
						"--set",
						"sessionRuntimeScheduling.enabled=false",
					),
				),
			);
			await assert.rejects(
				prepare(
					render(
						agent,
						session,
						"--set",
						"sessionRuntimeScheduling.runtimeClassName=sandboxed",
					),
				),
			);
		}
		if (agent === "eci" && session === "acs")
			await assert.rejects(
				prepare(
					render(
						agent,
						session,
						"--set",
						"agentWorkloadScheduling.enabled=false",
					),
				),
			);
		const rendered = render(agent, session);
		const [file] = await prepare(rendered);
		assert.equal(JSON.parse(await readFile(file)).transport, "paseo-sdk-pod");
		await f.save(f.jobs[0], {
			...selected,
			sessionRuntimePlacement:
				session === "acs"
					? undefined
					: { compute: "acs", architecture: "amd64" },
		});
		await assert.rejects(prepare(rendered), /PREFLIGHT_ACS_JOB_INVALID/);
		await f.save(f.jobs[0], {
			...selected,
			transport: undefined,
			sessionRuntimePlacement: undefined,
		});
		await assert.rejects(prepare(rendered), /PREFLIGHT_ACS_JOB_INVALID/);
	}
	await assert.rejects(prepare(render("eci", "eci")));
});
