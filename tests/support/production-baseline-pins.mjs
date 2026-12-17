import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

const pinPath = process.env.BASELINE_TEST_HISTORICAL_PINS;
if (!pinPath) throw new Error("Missing synthetic historical artifacts");
const pins = JSON.parse(readFileSync(pinPath, "utf8"));
// Only the published artifact references are substituted. The real CLI still
// fetches, verifies and unpacks ZIPs with its production reader.
registerHooks({
	load(url, context, nextLoad) {
		const result = nextLoad(url, context);
		if (!url.endsWith("/deploy/release/production-baseline-history.ts"))
			return result;
		let source =
			typeof result.source === "string"
				? result.source
				: Buffer.from(result.source).toString("utf8");
		for (const [original, synthetic] of Object.entries(pins)) {
			if (!source.includes(JSON.stringify(original)))
				throw new Error("Unknown artifact pin");
			source = source.replaceAll(
				JSON.stringify(original),
				JSON.stringify(synthetic),
			);
		}
		return { ...result, source };
	},
});
