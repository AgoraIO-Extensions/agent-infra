const sdkTemplates = new Map([
	["pi", { driver: "pi", protocol: "anthropic-messages-v1", evidence: "original-pi-driver-session", companionName: "pi-paseo", journalDirectory: "pi-driver" }],
	["opencode", { driver: "acp", protocol: "anthropic-messages-v1", evidence: "original-acp-driver-session", companionName: "opencode-paseo", journalDirectory: "acp-driver" }],
	["codex", { driver: "codex", protocol: "openai-responses-v1", evidence: "original-codex-driver-session", companionName: "pi-paseo", journalDirectory: "codex-paseo-driver" }],
	["claude", { driver: "claude", protocol: "anthropic-messages-v1", evidence: "original-claude-driver-session", companionName: "claude-paseo", journalDirectory: "claude-paseo-driver" }],
]);

/** The preflight must use the provider and protocol that actually serve this SDK route. */
export function paseoTemplateBinding(template, transport) {
	const binding = sdkTemplates.get(template);
	if (!binding || (transport !== "paseo-sdk-pod" && !(template === "pi" && transport === "paseo-sdk")))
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

/** A distinct Native Codex digest retained alongside the published SDK binding. */
export function isRetainedNativeCodexBinding(binding, releaseBinding) {
	return binding.templateId === "codex" && binding.transport === undefined &&
		releaseBinding?.templateId === "codex" && releaseBinding.transport === "paseo-sdk-pod" &&
		binding.imageDigest !== releaseBinding.imageDigest;
}
