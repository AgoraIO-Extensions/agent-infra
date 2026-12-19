import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { parseProductionEnvironmentValues } from "./production-evaluation-input.ts";

export function pendingOrdinaryProductionReadbackEnabled(files: readonly string[]): boolean {
	if (!files.length || files.some((file) => !isAbsolute(file))) throw new Error();
	let enabled = false;
	for (const file of files) {
		const values = parseProductionEnvironmentValues(readFileSync(file, "utf8"));
		const layer = values?.ordinaryProductionReadback;
		// Helm merges mappings in -f order and replaces them at a null value.
		if (layer === undefined) continue;
		if (layer === null) {
			enabled = false;
			continue;
		}
		if (typeof layer !== "object" || Array.isArray(layer)) throw new Error();
		if (!("enabled" in layer)) continue;
		if (typeof layer.enabled !== "boolean") throw new Error();
		enabled = layer.enabled;
	}
	return enabled;
}

if (import.meta.main) try {
	console.log(pendingOrdinaryProductionReadbackEnabled(process.argv.slice(2)) ? "enabled" : "disabled");
} catch {
	// The input files can contain credentials. Emit a fixed diagnostic only.
	console.error("DEPLOY_PRODUCTION_PENDING_RENDER_VALUES_INVALID");
	process.exitCode = 2;
}
