import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { publishSingleAgentTemplateValidation } from "../deploy/ack/runtime-inputs.ts";
import { readSingleAgentSessionCompute } from "../deploy/ack/template-model-preflight.mjs";
import {
	readSingleAgentTemplateValidationInput,
	templatePreflightValidationReceipt,
} from "../deploy/ack/template-validation.mjs";
import { templateValidationPayloadHashV1 } from "../packages/model-catalog/dist/index.mjs";

export { readSingleAgentSessionCompute };

import { workloadResourceConfigurationHashV1 } from "../packages/platform-core/src/workload-resource-configuration.ts";

const context = {
	sourceCommit: "a".repeat(40),
	clusterUid: "cluster-test",
	namespace: "test-release",
	namespaceUid: "namespace-test",
	installationId: "installation-test",
};
const template = {
	templateId: "opencode",
	driver: "acp",
	imageDigest: `sha256:${"b".repeat(64)}`,
	configurationRevision: "model-config-1",
	modelId: "model-1",
};
const preflights = new Map();
const unstarted = {
	readPublication: async () => ({ status: "absent" }),
	claimPublication: async () => true,
};

function worker(agent, session, architecture = "amd64") {
	const env = [
		{
			name: "AGENT_INFRA_AGENT_WORKLOAD_PLACEMENT",
			value: JSON.stringify({
				architecture,
				legacyUnplaced: "retain-until-lifecycle",
				compute: agent,
			}),
		},
	];
	if (session === "acs")
		env.push({
			name: "AGENT_INFRA_SESSION_RUNTIME_PLACEMENT",
			value: JSON.stringify({ architecture: "amd64", compute: session }),
		});
	return {
		kind: "Deployment",
		metadata: { name: "agent-infra-worker", namespace: context.namespace },
		spec: {
			template: { spec: { containers: [{ name: "platform-worker", env }] } },
		},
	};
}

async function fixture(t) {
	const dir = await mkdtemp(join(tmpdir(), "ack-release-test-"));
	const measured = t.mock.fn();
	preflights.set(dir, measured);
	t.after(() => preflights.delete(dir));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const jobFile = join(dir, "job.json");
	const bytes = JSON.stringify({ fixture: "no runtime executed" });
	await writeFile(jobFile, bytes, { mode: 0o600 });
	const binding = {
		revision: "deployment-1",
		releaseId: "release-1",
		agentId: "agent-1",
		expectedConfigurationRevision: 3,
		jobFile,
		jobFileSha256: createHash("sha256").update(bytes).digest("hex"),
		expected: { ...template, context, kubeconfig: join(dir, "workers.json") },
	};
	const setWorkers = (...items) =>
		writeFile(binding.expected.kubeconfig, JSON.stringify({ items }));
	await setWorkers(worker("eci", "eci"));
	await writeFile(
		join(dir, "kubectl"),
		`#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[4] !== "get" || args[5] !== "pods,deployments,replicasets") process.exit(2);
process.stdout.write(fs.readFileSync(args[1]));`,
		{ mode: 0o700 },
	);
	const previousPath = process.env.PATH;
	process.env.PATH = dir + ":" + previousPath;
	t.after(() => {
		process.env.PATH = previousPath;
	});
	return {
		dir,
		binding,
		setWorkers,
		readBinding: async () => binding,
		measured,
	};
}

// Only the mock publisher import below resolves its native measurement to this fixture.
export async function runSingleAgentTemplatePreflight(
	_jobFile,
	expected,
	dir,
	_hash,
	claim,
) {
	if (claim && !(await claim())) return;
	preflights.get(dir)();
	assert.deepEqual(expected.context, context);
	const measuredTemplate = {
		...template,
		templateId: expected.templateId,
		driver: expected.driver,
	};
	const sessionCompute = readSingleAgentSessionCompute(
		expected.kubeconfig,
		context.namespace,
	);
	const validatedAt = Date.now();
	const candidate = {
		...measuredTemplate,
		schemaVersion: 1,
		sourceCommit: context.sourceCommit,
		status: "passed",
		evidenceKind: "real-runtime-model",
		executionId: "test-execution",
		validatedAt,
		validUntil: validatedAt + 3_600_000,
	};
	const preflight = templatePreflightValidationReceipt({
		...candidate,
		...(expected.transport
			? {
					transport: expected.transport,
					transportEvidence: "original-codex-driver-session",
				}
			: {}),
		validationTarget: context,
		scope: "isolated-template-real-model",
		terminalStatus: "completed",
		modelFactSource: "protected-driver-journal",
		modelOperationCount: 1,
	});
	const validationFile = join(dir, "candidate.json");
	const preflightFile = join(dir, "preflight.json");
	await writeFile(validationFile, JSON.stringify(candidate), { mode: 0o600 });
	await writeFile(preflightFile, JSON.stringify(preflight), { mode: 0o600 });
	const capacityPolicy = {
		resourceProfileRef: "fixture",
		resources: {
			requests: { cpu: "100m", memory: "128Mi" },
			limits: { cpu: "1", memory: "2Gi" },
		},
		storageSize: "20Gi",
		storageClassName: "fixture-storage",
		...(sessionCompute === "acs" && {
			sessionRuntimePlacement: { compute: "acs", architecture: "amd64" },
		}),
	};
	const half = {
		requests: { cpu: "50m", memory: "64Mi" },
		limits: { cpu: "500m", memory: "1Gi" },
	};
	if (sessionCompute)
		await writeFile(
			join(dir, "runtime-capacity.receipt.json"),
			JSON.stringify({
				scope: "ack-runtime-capacity",
				sourceCommit: context.sourceCommit,
				imageDigest: expected.imageDigest,
				transport: expected.transport,
				computeInstanceId: sessionCompute + "-test01",
				resourceConfigurationHash:
					workloadResourceConfigurationHashV1(capacityPolicy),
				sessionRuntimePlacement: capacityPolicy.sessionRuntimePlacement,
				storageSize: capacityPolicy.storageSize,
				storageClassName: capacityPolicy.storageClassName,
				observedResources: capacityPolicy.resources,
				observedContainerResources: [
					{ name: "runtime", resources: half },
					{ name: "pi-paseo", resources: half },
				],
				completedAt: validatedAt,
				modelOperationCount: 1,
				terminalStatus: "completed",
				replyMatched: true,
			}),
			{ mode: 0o600 },
		);
	const expectations = {
		schemaVersion: 1,
		sourceSha: context.sourceCommit,
		minValidityMs: 60_000,
		templates: [
			{
				...measuredTemplate,
				transport: expected.transport,
				validationFile,
				preflightFile,
			},
		],
	};
	const input = await readSingleAgentTemplateValidationInput(
		expectations,
		expected.templateId,
		context,
		sessionCompute,
		capacityPolicy,
	);
	return { ...input, expectations, sessionCompute, capacityPolicy };
}

async function loadFixturePublisher() {
	const runtime = new URL(
		"../deploy/ack/runtime-inputs.ts?fixture",
		import.meta.url,
	);
	const hook = registerHooks({
		resolve(specifier, options, next) {
			if (
				options.parentURL === runtime.href &&
				specifier === "./template-model-preflight.mjs"
			)
				return { url: import.meta.url, shortCircuit: true };
			return next(specifier, options);
		},
	});
	try {
		return (await import(runtime)).publishSingleAgentTemplateValidation;
	} finally {
		hook.deregister();
	}
}

async function committedPublication(input) {
	await input.verifyBeforeWrite();
	const bytes = Buffer.from(input.recordBytes);
	return {
		status: "adopted",
		binding: structuredClone(input.binding),
		recordBytes: bytes,
		api: Buffer.from(bytes),
		worker: Buffer.from(bytes),
		result: "original adoption",
	};
}

test("identifies the workload writer by its deployed role when the Deployment is renamed", async (t) => {
	const { binding, setWorkers } = await fixture(t);
	const target = worker("eci", "acs");
	target.metadata.name = "isolated-workload-worker";
	await setWorkers(target);
	const observe = () =>
		readSingleAgentSessionCompute(
			binding.expected.kubeconfig,
			context.namespace,
		);
	assert.equal(observe(), "acs");

	await setWorkers(target, worker("eci", "acs"));
	assert.throws(observe, /WORKER_PLACEMENT_INVALID/);

	target.spec.template.spec.containers[0].name = "platform-api";
	await setWorkers(target);
	assert.throws(observe, /WORKER_PLACEMENT_INVALID/);
});

for (const session of ["eci", "acs"]) {
	test(`recovers the original ${session} publication after a lost response without another measurement or write`, async (t) => {
		const run = await loadFixturePublisher();
		const { dir, binding, readBinding, measured, setWorkers } =
			await fixture(t);
		if (session === "acs") {
			await setWorkers(worker("eci", session));
			Object.assign(binding.expected, {
				templateId: "codex",
				driver: "codex",
				transport: "paseo-sdk-pod",
			});
		}
		let history = { status: "absent" };
		const claimPublication = t.mock.fn(async () => {
			if (history.status !== "absent") return false;
			history = { status: "partial" };
			return true;
		});
		const readPublication = t.mock.fn(async () => history);
		const publish = t.mock.fn(async (input) => {
			history = await committedPublication(input);
			throw new Error("FIXTURE_RESPONSE_LOST");
		});
		const deployment = {
			readBinding,
			claimPublication,
			readPublication,
			publish,
		};
		await assert.rejects(run(deployment, dir), /FIXTURE_RESPONSE_LOST/);
		const original = JSON.parse(history.recordBytes);
		t.mock.method(Date, "now", () => original.candidate.validUntil + 1);
		await rm(dir, { recursive: true });
		assert.equal(await run(deployment, dir, binding), "original adoption");
		assert.equal(claimPublication.mock.callCount(), 1);
		assert.equal(readPublication.mock.callCount(), 2);
		assert.equal(await run(deployment, dir), "original adoption");
		assert.equal(measured.mock.callCount(), 1);
		assert.equal(publish.mock.callCount(), 1);
	});
}

test("read-only recovery preserves incomplete or unavailable history even when both consumers agree", async (t) => {
	const run = await loadFixturePublisher();
	const { dir, binding, readBinding, measured } = await fixture(t);
	const claimPublication = t.mock.fn();
	const publish = t.mock.fn();
	const deployment = { readBinding, claimPublication, publish };
	const bytes = Buffer.from("matching local input");
	await writeFile(join(dir, "candidate.json"), bytes);
	for (const status of ["absent", "partial", "expired", "unknown"]) {
		deployment.readPublication = async () => ({
			status,
			api: bytes,
			worker: bytes,
		});
		const code = new RegExp(
			`RUNTIME_INPUT_SINGLE_AGENT_PUBLICATION_${status.toUpperCase()}`,
		);
		await assert.rejects(run(deployment, dir, binding), code);
		if (status !== "absent") await assert.rejects(run(deployment, dir), code);
	}
	deployment.readPublication = async () => {
		throw new Error("DEPLOYMENT_UNAVAILABLE");
	};
	await assert.rejects(run(deployment, dir), /DEPLOYMENT_UNAVAILABLE/);
	delete deployment.readPublication;
	await assert.rejects(run(deployment, dir, binding), /RECOVERY_UNAVAILABLE/);
	assert.equal(measured.mock.callCount(), 0);
	assert.equal(claimPublication.mock.callCount(), 0);
	assert.equal(publish.mock.callCount(), 0);
});

test("recovery verifies the original approval, adopted payload, and both current roles", async (t) => {
	const run = await loadFixturePublisher();
	const { dir, binding, readBinding, measured } = await fixture(t);
	let history = { status: "absent" };
	const publish = t.mock.fn(async (input) => {
		history = await committedPublication(input);
		return history;
	});
	const deployment = {
		...unstarted,
		readBinding,
		readPublication: async () => history,
		publish,
	};
	await run(deployment, dir);
	const original = history;
	for (const field of ["api", "worker", "recordBytes"]) {
		history = { ...original, [field]: undefined };
		await assert.rejects(run(deployment, dir, binding), /READBACK_FAILED/);
	}
	history = { ...original, api: Buffer.from("a"), worker: Buffer.from("a") };
	await assert.rejects(run(deployment, dir, binding), /READBACK_FAILED/);
	for (const change of [
		{ agentId: "other-agent" },
		{ revision: "other-approval" },
		{ expectedConfigurationRevision: 4 },
		{ jobFileSha256: "d".repeat(64) },
		{ expected: { ...binding.expected, modelId: "other-model" } },
		{
			expected: {
				...binding.expected,
				context: { ...context, namespaceUid: "other-namespace" },
			},
		},
	]) {
		const replaced = { ...binding, ...change };
		history = { ...original, binding: replaced };
		await assert.rejects(run(deployment, dir, binding), /BINDING_CHANGED/);
		deployment.readBinding = async () => replaced;
		await assert.rejects(run(deployment, dir, binding), /BINDING_CHANGED/);
		deployment.readBinding = readBinding;
	}
	for (const change of [
		{ status: "failed" },
		{ evidenceKind: "simulation" },
		{ modelId: "other-model" },
	]) {
		const record = JSON.parse(original.recordBytes);
		Object.assign(record.candidate, change);
		record.adoption.candidatePayloadSha256 = templateValidationPayloadHashV1(
			record.candidate,
		);
		const bytes = Buffer.from(JSON.stringify(record));
		history = { ...original, recordBytes: bytes, api: bytes, worker: bytes };
		await assert.rejects(
			run(deployment, dir, binding),
			/TEMPLATE_VALIDATION_FAILED/,
		);
	}
	history = original;
	deployment.readPublication = async () => {
		deployment.readBinding = async () => {
			throw new Error("APPROVAL_WITHDRAWN");
		};
		return history;
	};
	await assert.rejects(run(deployment, dir, binding), /APPROVAL_WITHDRAWN/);
	const sharedBinding = structuredClone(binding);
	deployment.readBinding = async () => {
		sharedBinding.agentId = "replacement-agent";
		return sharedBinding;
	};
	deployment.readPublication = async () => ({
		...original,
		binding: sharedBinding,
	});
	await assert.rejects(run(deployment, dir, sharedBinding), /BINDING_CHANGED/);
	assert.equal(measured.mock.callCount(), 1);
	assert.equal(publish.mock.callCount(), 1);
});

test("concurrent first attempts measure once and the losing caller reads the original progress", async (t) => {
	const run = await loadFixturePublisher();
	const { dir, readBinding, measured } = await fixture(t);
	const readers = Promise.withResolvers();
	const lostClaim = Promise.withResolvers();
	let history = { status: "absent" };
	let firstReads = 0;
	const deployment = {
		readBinding,
		async readPublication() {
			const observed = history;
			if (observed.status === "absent") {
				if (++firstReads === 2) readers.resolve();
				await readers.promise;
			} else if (observed.status === "partial") lostClaim.resolve();
			return observed;
		},
		async claimPublication() {
			if (history.status !== "absent") return false;
			history = { status: "partial" };
			return true;
		},
		publish: t.mock.fn(async (input) => {
			await lostClaim.promise;
			history = await committedPublication(input);
			return history;
		}),
	};
	const outcomes = await Promise.allSettled([
		run(deployment, dir),
		run(deployment, dir),
	]);
	assert.deepEqual(
		outcomes
			.filter((outcome) => outcome.status === "fulfilled")
			.map((outcome) => outcome.value),
		["original adoption"],
	);
	assert.match(
		outcomes.find((outcome) => outcome.status === "rejected").reason.message,
		/PUBLICATION_PARTIAL/,
	);
	assert.equal(measured.mock.callCount(), 1);
	assert.equal(deployment.publish.mock.callCount(), 1);
	assert.equal(await run(deployment, dir), "original adoption");
});

test("native publisher refuses a supplied fixture without a measured job", async (t) => {
	const { dir, binding, readBinding } = await fixture(t);
	await runSingleAgentTemplatePreflight(binding.jobFile, binding.expected, dir);
	const publish = t.mock.fn();
	const claimPublication = t.mock.fn();
	await assert.rejects(
		publishSingleAgentTemplateValidation(
			{ ...unstarted, readBinding, publish, claimPublication },
			dir,
		),
		/JOB_UNBOUNDED/,
	);
	assert.equal(claimPublication.mock.callCount(), 0);
	assert.equal(publish.mock.callCount(), 0);
});

test("single-Agent adoption requires a checked write and the same bytes from both roles", async (t) => {
	const run = await loadFixturePublisher();
	const { dir, binding, readBinding } = await fixture(t);
	const result = await run(
		{
			...unstarted,
			readBinding,
			async publish(input) {
				await input.verifyBeforeWrite();
				assert.deepEqual(input.binding, binding);
				const record = JSON.parse(input.recordBytes);
				assert.equal(record.kind, "adopted-template-validation");
				assert.deepEqual(record.adoption.target, context);
				assert.equal(record.candidate.executionId, "test-execution");
				assert.equal(input.expiresAt, record.candidate.validUntil);
				return {
					api: Buffer.from(input.recordBytes),
					worker: Buffer.from(input.recordBytes),
					result: "read back",
				};
			},
		},
		dir,
	);
	assert.equal(result, "read back");

	for (const omitted of ["verification", "api", "worker"]) {
		await assert.rejects(
			run(
				{
					...unstarted,
					readBinding,
					async publish(input) {
						if (omitted !== "verification") await input.verifyBeforeWrite();
						return {
							api: omitted === "api" ? undefined : input.recordBytes,
							worker:
								omitted === "worker"
									? Buffer.from("older revision")
									: input.recordBytes,
						};
					},
				},
				dir,
			),
			/RUNTIME_INPUT_SECRET_READBACK_FAILED/,
			omitted,
		);
	}
});

test("replacing the target Agent or deployment revision before commit prevents the write", async (t) => {
	const run = await loadFixturePublisher();
	for (const change of [{ agentId: "agent-2" }, { revision: "deployment-2" }]) {
		const { dir, binding, readBinding } = await fixture(t);
		const write = t.mock.fn();
		await assert.rejects(
			run(
				{
					...unstarted,
					readBinding,
					async publish(input) {
						Object.assign(binding, change);
						await input.verifyBeforeWrite();
						write();
					},
				},
				dir,
			),
			/RUNTIME_INPUT_SINGLE_AGENT_BINDING_CHANGED/,
		);
		assert.equal(write.mock.callCount(), 0);
	}
});

test("single-Agent publication binds the measured Session instance while old Workers can still write", async (t) => {
	const run = await loadFixturePublisher();
	const { dir, binding, readBinding, setWorkers } = await fixture(t);
	const deploy = {
		...unstarted,
		readBinding,
		async publish(input) {
			await input.verifyBeforeWrite();
			return {
				api: input.recordBytes,
				worker: input.recordBytes,
				result: "adopted",
			};
		},
	};
	const oldPod = {
		kind: "Pod",
		spec: worker("eci", "acs").spec.template.spec,
		status: { phase: "Running" },
	};
	await setWorkers(worker("eci", "eci"), oldPod);
	await assert.rejects(run(deploy, dir), /RUNTIME_INPUT_COMPUTE_DRIFT/);

	const current = worker("acs", "eci");
	await setWorkers(current);
	await assert.rejects(run(deploy, dir), /TEMPLATE_EXPECTATION_INVALID/);
	Object.assign(binding.expected, {
		templateId: "codex",
		driver: "codex",
		transport: "paseo-sdk-pod",
	});
	const spec = worker("eci", "eci").spec.template.spec;
	const eciWriter = { ...oldPod, spec };
	const legacy = {
		...oldPod,
		spec: { containers: [{ name: "platform-worker" }] },
	};
	for (const writer of [
		legacy,
		{ ...oldPod, spec: worker("eci", "eci", "arm64").spec.template.spec },
	]) {
		await setWorkers(current, writer);
		await assert.rejects(run(deploy, dir), /ACS_WORKER_PLACEMENT_UNPROVEN/);
	}
	const consumer = spec.containers[0];
	consumer.envFrom = [{ prefix: "OBS_", configMapRef: { name: "metrics" } }];
	const drained = {
		kind: "Deployment",
		metadata: { name: "retired-worker" },
		spec: { replicas: 0, template: { spec: legacy.spec } },
		status: { replicas: 0 },
	};
	await setWorkers(
		current,
		eciWriter,
		{ ...legacy, status: { phase: "Succeeded" } },
		drained,
	);
	assert.equal(await run(deploy, dir), "adopted");
	await setWorkers(current, { ...drained, status: { replicas: 1 } });
	await assert.rejects(run(deploy, dir), /ACS_WORKER_PLACEMENT_UNPROVEN/);
	consumer.envFrom[0].prefix = "AGENT_INFRA_SESSION_";
	await setWorkers(current, eciWriter);
	await assert.rejects(run(deploy, dir), /ACS_WORKER_PLACEMENT_UNPROVEN/);
	for (const released of [current, worker("eci", "acs")]) {
		await setWorkers(released);
		assert.equal(await run(deploy, dir), "adopted");
	}
	for (const change of [
		() => appendFile(join(dir, "runtime-capacity.receipt.json"), "\n"),
		() => setWorkers(current),
	]) {
		await setWorkers(worker("eci", "acs"));
		const write = t.mock.fn();
		await assert.rejects(
			run(
				{
					...unstarted,
					readBinding,
					async publish(input) {
						await change();
						await input.verifyBeforeWrite();
						write();
					},
				},
				dir,
			),
			/RUNTIME_INPUT_(LOCAL|COMPUTE)_DRIFT/,
		);
		assert.equal(write.mock.callCount(), 0);
	}
});
