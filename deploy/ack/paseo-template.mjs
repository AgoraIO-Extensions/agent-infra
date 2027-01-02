import { createHash } from "node:crypto";

const sdkTemplates = new Map([
	["pi", { driver: "pi", protocol: "anthropic-messages-v1", evidence: "original-pi-driver-session", companionName: "pi-paseo", journalDirectory: "pi-driver" }],
	["opencode", { driver: "acp", protocol: "anthropic-messages-v1", evidence: "original-acp-driver-session", companionName: "opencode-paseo", journalDirectory: "acp-driver" }],
	["codex", { driver: "codex", protocol: "openai-responses-v1", evidence: "original-codex-driver-session", companionName: "pi-paseo", journalDirectory: "codex-paseo-driver" }],
	["claude", { driver: "claude", protocol: "anthropic-messages-v1", evidence: "original-claude-driver-session", companionName: "claude-paseo", journalDirectory: "claude-paseo-driver" }],
]);

/** The preflight must use the provider and protocol that actually serve this SDK route. */
export function paseoTemplateBinding(template, transport) {
	const binding = sdkTemplates.get(template);
	if (!binding || transport !== "paseo-sdk-pod")
		throw new Error("PREFLIGHT_TRANSPORT_INVALID");
	return binding;
}

/** The measured 20/80 split is approved only for the OpenCode SDK Pod. */
export function validCompanionCpuLimit(templateId, transport, percent) {
	return percent === undefined || (templateId === "opencode" && transport === "paseo-sdk-pod" && percent === 80);
}

export function paseoTemplateEvidence(template, transport) {
	return paseoTemplateBinding(template, transport).evidence;
}

/** Standard Native and SDK bindings for a template use the same Driver and protocol. */
export function matchesTemplateDriverProtocol(binding) {
	const expected = sdkTemplates.get(binding?.templateId);
	return expected !== undefined && binding.driver === expected.driver && binding.protocol === expected.protocol;
}

/** Only the single-account publisher and its protected preflight select this route.
 * Historical Worker rows stay addressable by their own immutable digests. */
export function assertPilotCodexBinding(release, workers, digest, imageReference) {
	const rows = Array.isArray(workers) && workers.filter(row => row?.templateId === "codex" && row.imageDigest === digest);
	const matches = row => row?.templateId === "codex" && row.imageDigest === digest &&
		matchesTemplateDriverProtocol(row) && row.transport === "paseo-sdk-pod" &&
		row.paseoStdioCandidate === undefined && row.companionCpuLimitPercent === undefined &&
		(row.imageRepository === undefined || `${row.imageRepository}@${digest}` === imageReference);
	if (!/^sha256:[a-f0-9]{64}$/u.test(digest) || typeof imageReference !== "string" ||
		!imageReference.endsWith(`/agent-runtime-codex@${digest}`) ||
		!matches(release) || rows?.length !== 1 || !matches(rows[0]))
		throw new Error("PILOT_CODEX_BINDING_INVALID");
	// Same key order as the Worker's canonical model binding. The API may omit
	// its pull repository; the verified release supplies that exact reference.
	const hash = row => createHash("sha256").update(JSON.stringify({
		driver: row.driver, imageDigest: row.imageDigest,
		imageRepository: row.imageRepository ?? imageReference.slice(0, -(digest.length + 1)),
		protocol: row.protocol, templateId: row.templateId, transport: row.transport,
	})).digest("hex");
	const releaseBindingSha256 = hash(release);
	const workerBindingSha256 = hash(rows[0]);
	if (releaseBindingSha256 !== workerBindingSha256) throw new Error("PILOT_CODEX_BINDING_INVALID");
	return { releaseBindingSha256, workerBindingSha256 };
}

/** A distinct Native Codex digest retained alongside the published SDK binding. */
export function isRetainedNativeCodexBinding(binding, releaseBinding) {
	return binding.templateId === "codex" && binding.transport === undefined &&
		releaseBinding?.templateId === "codex" && releaseBinding.transport === "paseo-sdk-pod" &&
		binding.imageDigest !== releaseBinding.imageDigest;
}
