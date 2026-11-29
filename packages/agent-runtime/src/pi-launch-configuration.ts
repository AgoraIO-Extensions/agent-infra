import { join } from "node:path";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { DurableJsonFile } from "./durable-json.js";

export function piCatalogModel(model: string) {
	return Object.values(ANTHROPIC_MODELS).find((entry) => entry.id === model);
}

export async function writePiConfiguration(
	config: string,
	model: string,
	levels: readonly string[],
	effort: string,
	endpoint: string,
	nativeSkillEnabled: boolean,
	autoCompaction = false,
) {
	const catalogModel = piCatalogModel(model);
	const write = async (name: string, value: Record<string, unknown>) => {
		const file = await DurableJsonFile.open(
			join(config, name),
			{} as Record<string, unknown>,
		);
		await file.update((state) => {
			for (const key of Object.keys(state)) delete state[key];
			Object.assign(state, value);
		});
	};
	await write("settings.json", {
		defaultProvider: "configured",
		defaultModel: model,
		defaultThinkingLevel: effort,
		compaction: { enabled: autoCompaction },
		retry: { enabled: false },
		packages: [],
		enableSkillCommands: nativeSkillEnabled,
	});
	await write("models.json", {
		providers: {
			configured: {
				api: "anthropic-messages",
				baseUrl: endpoint,
				apiKey: "$AGENT_INFRA_PI_MODEL_TOKEN",
				models: [
					{
						id: model,
						name: "Configured model",
						input: catalogModel?.input ?? ["text"],
						inputLimits: catalogModel?.inputLimits,
						reasoning: true,
						contextWindow: 200000,
						maxTokens: 16384,
						thinkingLevelMap: Object.fromEntries(
							["off", "minimal", "low", "medium", "high", "xhigh", "max"].map(
								(level) => [level, levels.includes(level) ? level : null],
							),
						),
						compat: {
							forceAdaptiveThinking: true,
							supportsMidConvoEffort: false,
							supportsEagerToolInputStreaming: false,
						},
					},
				],
			},
		},
	});
}
