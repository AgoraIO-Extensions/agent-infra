import { targets } from "./targets.mjs";

const selected = (
	process.env.PROPERTY_TARGETS ?? Object.keys(targets).join(",")
).split(",");
export default {
	mutate: selected.map((name) => targets[name].source),
	ignorePatterns: [
		"**/*",
		"!tests/properties/**",
		...Object.values(targets).map((target) => "!" + target.source),
	],
	testRunner: "command",
	commandRunner: {
		command: "PROPERTY_MUTATION=1 node tests/properties/run.mjs",
	},
	coverageAnalysis: "off",
	reporters: ["clear-text", "json"],
	jsonReporter: {
		fileName:
			(process.env.PROPERTY_EVIDENCE || "reports/mutation") + "/mutation.json",
	},
	concurrency: 2,
	// These targets only use string literals for exception messages.
	mutator: { excludedMutations: ["StringLiteral"] },
	thresholds: { break: 100 },
};
