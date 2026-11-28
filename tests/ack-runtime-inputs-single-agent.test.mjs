import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { publishSingleAgentTemplateValidation } from "../deploy/ack/runtime-inputs.ts";
import {
	readSingleAgentTemplateValidationInput,
	templatePreflightValidationReceipt,
} from "../deploy/ack/template-validation.mjs";
import { templateValidationPayloadHashV1 } from "../packages/model-catalog/dist/index.mjs";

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
		expected: { ...template, context, kubeconfig: join(dir, "unused") },
	};
	return { dir, binding, readBinding: async () => binding, measured };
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
	const validatedAt = Date.now();
	const candidate = {
		...template,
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
	const expectations = {
		schemaVersion: 1,
		sourceSha: context.sourceCommit,
		minValidityMs: 60_000,
		templates: [{ ...template, validationFile, preflightFile }],
	};
	const input = await readSingleAgentTemplateValidationInput(
		expectations,
		template.templateId,
		context,
	);
	return { ...input, expectations };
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

test("recovers the original completed publication after a lost response without another measurement or write", async (t) => {
	const run = await loadFixturePublisher();
	const { dir, binding, readBinding, measured } = await fixture(t);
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
