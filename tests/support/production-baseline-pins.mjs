import { registerHooks } from "node:module";

const artifactFixture = new URL(
	"./production-baseline-published-artifacts.mjs",
	import.meta.url,
).href;
const recordsFixture = new URL(
	"./production-baseline-records-io.mjs",
	import.meta.url,
).href;

// Only the historical inputs and unavailable external I/O have test implementations.
registerHooks({
	resolve(specifier, context, nextResolve) {
		const result = nextResolve(specifier, context);
		if (
			result.url.endsWith(
				"/deploy/release/production-baseline-published-artifacts.ts",
			) &&
			context.parentURL !== artifactFixture
		) {
			return { url: artifactFixture, format: "module", shortCircuit: true };
		}
		if (
			process.env.BASELINE_TEST_REDEMPTION_RECORDS &&
			result.url.endsWith("/deploy/ack/historical-ordinary-readback-source.ts")
		) {
			return { url: recordsFixture, format: "module", shortCircuit: true };
		}
		return result;
	},
});
