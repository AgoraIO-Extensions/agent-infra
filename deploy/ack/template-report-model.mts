import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { RuntimeModelConfigurationV4Schema } from "../../packages/contracts/src/runtime/configuration-v4.ts";

export function readTemplateReportModel(
	bytes: Uint8Array,
	expected: {
		sha256: string;
		configVersion: string;
		modelOptionId: string;
		modelId: string;
		reasoningLevel: string;
		approvedRelayOrigin: string;
	},
) {
	const reject = "REPORT_MODEL_CONFIGURATION_MISMATCH";
	assert(
		createHash("sha256").update(bytes).digest("hex") === expected.sha256,
		reject,
	);
	const text = new TextDecoder("utf-8", {
		fatal: true,
		ignoreBOM: true,
	}).decode(bytes);
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error(reject);
	}
	const config = RuntimeModelConfigurationV4Schema.safeParse(parsed);
	assert(
		config.success && config.data.configVersion === expected.configVersion,
		reject,
	);
	const selected = config.data.modelOptions.find(
		(option) => option.modelOptionId === expected.modelOptionId,
	);
	assert(
		selected &&
			selected.model === expected.modelId &&
			selected.protocol === "anthropic-messages-v1" &&
			selected.reasoningLevels.some(
				(level) => level === expected.reasoningLevel,
			),
		reject,
	);
	const relay = new URL(expected.approvedRelayOrigin);
	assert(
		relay.protocol === "https:" &&
			relay.origin === expected.approvedRelayOrigin,
		reject,
	);
	assert(
		config.data.modelOptions.every(
			(option) => new URL(option.endpoint).origin === relay.origin,
		),
		reject,
	);
	return text;
}
