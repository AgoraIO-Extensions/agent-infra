// Executed inside each Ready Pod with its actual configuration module and environment.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { standardTemplateReadinessV1 } from "@agent-infra/model-catalog";

const [component, raw] = process.argv.slice(2);
const expected = JSON.parse(raw);
const context = expected.record.adoption.target;
const candidate = expected.record.candidate;
// Match readTemplateReadiness in the fixed original Platform API.
function apiValidationRef(template, validationRevision) {
	const registration = {
		templateId: template.templateId,
		imageDigest: template.imageDigest,
		modelBinding: template.modelBinding,
		configurationRevision: template.configurationRevision,
	};
	return `template-${createHash("sha256").update(JSON.stringify({ registration, validation: validationRevision })).digest("hex")}`;
}

if (component === "candidate-reference") {
	// Calculate with the original API image and its currently mounted model binding.
	const { apiInput } = await import(process.env.PLATFORM_API_CONFIGURATION_MODULE);
	const templates = apiInput.templates.filter(template => template.templateId === "codex");
	assert(templates.length === 1 && candidate.templateId === "codex");
	const [current] = templates;
	assert(current.imageDigest === expected.previousDigest && current.modelBinding?.imageDigest === expected.previousDigest);
	const proposed = {
		templateId: candidate.templateId, imageDigest: candidate.imageDigest,
		modelBinding: { ...current.modelBinding, imageDigest: candidate.imageDigest },
		configurationRevision: candidate.configurationRevision,
	};
	const readiness = standardTemplateReadinessV1({
		...proposed, binding: proposed.modelBinding, validationContext: context,
		validation: expected.record, now: Date.now(),
	});
	assert.equal(readiness.state, "ready");
	process.stdout.write(apiValidationRef(proposed, readiness.revision));
	process.exit(0);
}
async function assertMountedRecord() {
	if (expected.recordSha256)
		assert.equal(createHash("sha256").update(await readFile(expected.recordFile)).digest("hex"), expected.recordSha256);
}
assert.equal(candidate.templateId, "codex");
assert.equal(expected.profile?.imageDigest, candidate.imageDigest);
const acs = typeof expected.acsRepository === "string";
const allowUnverified = expected.externalServiceTrial === true;
if (allowUnverified) assert.equal(context.namespace, "agent-infra-ext4425");
const retainedPairs = expected.retainedPairs ?? [];
assert(Array.isArray(retainedPairs));
assert(retainedPairs.every(pair => pair.templateId === "codex" && pair.imageDigest !== candidate.imageDigest && /^sha256:[a-f0-9]{64}$/.test(pair.imageDigest)));
assert.equal(new Set(retainedPairs.map(pair => pair.imageDigest)).size, retainedPairs.length);
if (!allowUnverified && !acs) assert.equal(retainedPairs.length, 0);
function selectedBinding(bindings) {
	assert(Array.isArray(bindings));
	if (!allowUnverified && !acs) assert.equal(bindings.length, 1);
	if (allowUnverified) {
		assert(bindings.every(binding => ["codex", "claude", "opencode", "pi"].includes(binding.templateId)));
		if (component === "api") {
			assert(bindings.length > 0 && bindings.length <= 4);
			assert.equal(new Set(bindings.map(binding => binding.templateId)).size, bindings.length);
		} else {
			assert(bindings.length > 0 && bindings.length <= 4 + retainedPairs.length);
			assert.equal(new Set(bindings.map(binding => `${binding.templateId}@${binding.imageDigest}`)).size, bindings.length);
			const others = bindings.filter(binding => binding.templateId !== "codex");
			assert.equal(new Set(others.map(binding => binding.templateId)).size, others.length);
			const codex = bindings.filter(binding => binding.templateId === "codex");
			const allowed = new Set([candidate.imageDigest, ...retainedPairs.map(pair => pair.imageDigest)]);
			assert.equal(codex.length, allowed.size);
			assert(codex.every(binding => allowed.has(binding.imageDigest) && binding.driver === "codex" && binding.protocol === "openai-responses-v1"));
		}
	}
	if (acs && component === "worker") for (const expected of retainedPairs) {
		const retained = bindings.filter(binding => binding.templateId === expected.templateId && binding.imageDigest === expected.imageDigest);
		assert.equal(retained.length, 1);
		assert.equal(retained[0].transport, expected.transport);
		assert.equal(retained[0].driver, "codex");
		assert.equal(retained[0].protocol, "openai-responses-v1");
	}
	const selected = bindings.filter(binding => binding.templateId === candidate.templateId && binding.imageDigest === candidate.imageDigest);
	assert.equal(selected.length, 1);
	return selected[0];
}
const coreTrial = !acs && context.namespace === "ack-community-m1-4405";
const officialRepository = "ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex";
const repository = expected.acsRepository ?? officialRepository;
const qualifiedImage = `${repository}@${candidate.imageDigest}`;
function assertSdkBinding(binding, fallbackRepository) {
	assert.equal(binding?.templateId, "codex");
	assert.equal(binding.driver, "codex");
	assert.equal(binding.protocol, "openai-responses-v1");
	assert.equal(binding.transport, "paseo-sdk-pod");
	assert.equal(binding.imageDigest, candidate.imageDigest);
	assert.equal(binding.imageRepository ?? fallbackRepository, repository);
}
if (component === "api") {
	if (acs) assert.equal(process.env.PLATFORM_SIG_CORE_NEW_SESSIONS_NAMESPACE, undefined);
	const { apiInput } = await import(process.env.PLATFORM_API_CONFIGURATION_MODULE);
	const template = selectedBinding(apiInput.templates);
	if (coreTrial || acs) {
		assert.equal(template.imageReference, qualifiedImage);
		assertSdkBinding(template.modelBinding, apiInput.imageRepository);
		if (expected.bindingOnly) {
			process.stdout.write("verified");
			process.exit(0);
		}
	}
	if (!acs) for (const unused of apiInput.templates.filter(entry => entry !== template))
		assert.deepEqual(await unused.loadValidation(AbortSignal.timeout(10000)), {});
	const validation = await template.loadValidation(AbortSignal.timeout(10000));
	assert.deepEqual(validation, expected.record);
	assert.deepEqual(template.validationContext, context);
	const readiness = standardTemplateReadinessV1({
		templateId: template.templateId, imageDigest: template.imageDigest,
		binding: template.modelBinding, configurationRevision: template.configurationRevision,
		validation, validationContext: template.validationContext, now: Date.now(),
	});
	assert.equal(readiness.state, "ready");
	if (expected.validationRef) assert.equal(apiValidationRef(template, readiness.revision), expected.validationRef);
	await assertMountedRecord();
	process.stdout.write("verified");
} else {
	assert.equal(component, "worker");
	const config = new URL("./configuration.mjs", process.env.PLATFORM_WORKER_DEPLOYMENT_MODULE);
	const { workloadInput } = await import(config.href);
	const binding = selectedBinding(workloadInput.templateModelBindings);
	if (acs) {
		assert.equal(process.env.AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE, undefined);
		const agentPlacement = JSON.parse(process.env.AGENT_INFRA_AGENT_WORKLOAD_PLACEMENT);
		const session = process.env.AGENT_INFRA_SESSION_RUNTIME_PLACEMENT;
		assert.equal(agentPlacement.architecture, "amd64");
		assert.equal(agentPlacement.compute ?? "eci", expected.acsPlacement.agent);
		assert.deepEqual(session === undefined ? undefined : JSON.parse(session), expected.acsPlacement.session === "acs" ? {architecture:"amd64",compute:"acs"} : undefined);
	}
	if (coreTrial || acs) {
		assertSdkBinding(binding, workloadInput.policy.imageRepository);
		assert.equal(process.env.PLATFORM_WORKER_NAMESPACE, context.namespace);
		assert.equal(workloadInput.policy.namespace, context.namespace);
		if (coreTrial) assert.equal(process.env.AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE, qualifiedImage);
		if (expected.bindingOnly) {
			process.stdout.write("verified");
			process.exit(0);
		}
	}
	if (!acs) for (const unused of workloadInput.templateModelBindings.filter(entry => entry !== binding)) {
		if (allowUnverified && unused.templateId === "codex") {
			assert(retainedPairs.some(pair => pair.imageDigest === unused.imageDigest));
			continue;
		}
		assert.deepEqual(JSON.parse(await readFile(join(dirname(expected.recordFile), `template-validation-${unused.templateId}.json`), "utf8")), {});
	}
	assert.equal(binding.templateId, candidate.templateId);
	assert.equal(binding.imageDigest, candidate.imageDigest);
	assert.equal(binding.driver, "codex");
	assert.equal(binding.protocol, "openai-responses-v1");
	assert.equal(workloadInput.policy.namespace, context.namespace);
	assert.deepEqual(workloadInput.executionCapacityProfiles, allowUnverified || acs ? expected.profiles : [expected.profile]);
	const validation = JSON.parse(await readFile(expected.recordFile, "utf8"));
	assert.deepEqual(validation, expected.record);
	await assertMountedRecord();
	const {resourceProfileRef, resources, codexSessionExecutor, workspaceSnapshotEgress, storageSize, storageClassName} = workloadInput.policy;
	process.stdout.write(JSON.stringify({resourceProfileRef, sessionRuntimePlacement: process.env.AGENT_INFRA_SESSION_RUNTIME_PLACEMENT === undefined ? undefined : JSON.parse(process.env.AGENT_INFRA_SESSION_RUNTIME_PLACEMENT), resources, codexSessionExecutor, workspaceSnapshotEgress, storageSize, storageClassName}));
}
