import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { targets } from "./targets.mjs";

if (process.argv[2]) {
	const record = JSON.parse(readFileSync(process.argv[2], "utf8"));
	assert(Object.hasOwn(targets, record.target), "Unknown recorded target");
	targets[record.target].check(record.input);
	console.log(record.target, "recorded example passed");
	process.exit(0);
}

const corpus = JSON.parse(
	readFileSync(new URL("./corpus.json", import.meta.url)),
);
const names = process.env.PROPERTY_TARGETS?.split(",") ?? Object.keys(targets);
const seed = Number(process.env.PROPERTY_SEED ?? 4817);
const runs = process.env.PROPERTY_MODE === "full" ? 2500 : 40;
assert(Number.isSafeInteger(seed), "Expected an integer property seed");

for (const name of names) {
	const target = targets[name];
	assert(target, "Unknown property target");
	const result = fc.check(fc.property(target.input, target.check), {
		seed,
		numRuns: runs,
		examples: corpus[name].map((input) => [input]),
	});
	if (!result.failed) {
		console.log(name, result.numRuns, "passed", "seed", seed);
		continue;
	}
	const [input] = result.counterexample;
	const replay = () => {
		try {
			target.check(input);
			return false;
		} catch (error) {
			return (
				error instanceof Error &&
				error.message === result.errorInstance?.message
			);
		}
	};
	const reproduced = replay() && replay();
	const record = {
		target: name,
		sourceSha: process.env.PROPERTY_SOURCE_SHA,
		seed: result.seed,
		path: result.counterexamplePath,
		input,
		reproduced,
		error: result.errorInstance?.message,
	};
	console.error(JSON.stringify(record));
	if (process.env.PROPERTY_EVIDENCE && !process.env.PROPERTY_MUTATION) {
		mkdirSync(process.env.PROPERTY_EVIDENCE, { recursive: true });
		writeFileSync(
			join(process.env.PROPERTY_EVIDENCE, name + ".json"),
			JSON.stringify(record, null, 2),
		);
	}
	if (reproduced) process.exitCode = 1;
}
