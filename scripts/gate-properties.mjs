import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { targets } from "../tests/properties/targets.mjs";

const [mode, base, head] = process.argv.slice(2);
if (!["minimal", "full"].includes(mode))
	throw new Error("Expected minimal or full");
const sha = execFileSync("git", ["rev-parse", "HEAD"], {
	encoding: "utf8",
}).trim();
if (head && (!/^[a-f0-9]{40}$/.test(head) || sha !== head))
	throw new Error("Gate checkout differs from the requested head");
let selected = Object.keys(targets).filter((name) =>
	existsSync(targets[name].source),
);
if (mode === "minimal" && base) {
	if (!/^[a-f0-9]{40}$/.test(base))
		throw new Error("Expected a full PR base SHA");
	const files = execFileSync(
		"git",
		["diff", "--name-only", "-z", base + "..." + sha],
		{ encoding: "utf8" },
	).split("\0");
	const common = files.some((file) =>
		/^(tests\/properties\/|scripts\/gate-properties\.mjs|\.github\/workflows\/(ci|daily-gate)\.yml|pnpm-lock\.yaml|package\.json)/.test(
			file,
		),
	);
	selected = selected.filter(
		(name) => common || files.some((file) => targets[name].paths.test(file)),
	);
}
const seed = Number(
	process.env.PROPERTY_SEED ??
		createHash("sha256")
			.update([sha, process.env.GITHUB_RUN_ID, mode].join("/"))
			.digest()
			.readInt32BE(),
);
const evidence = resolve(process.env.PROPERTY_EVIDENCE ?? ".gate-properties");
mkdirSync(evidence, { recursive: true });
const env = {
	...process.env,
	PROPERTY_SEED: String(seed),
	PROPERTY_MODE: mode,
	PROPERTY_SOURCE_SHA: sha,
	PROPERTY_EVIDENCE: evidence,
	PROPERTY_TARGETS: selected.join(","),
};
const run = (command, args) => {
	const result = spawnSync(command, args, { env, stdio: "inherit" });
	if (result.error) throw result.error;
	return result.status === 0;
};
const report = {
	sourceSha: sha,
	seed,
	mode,
	targets: selected,
	status: "skipped",
	reason: "no affected target",
};
if (selected.length) {
	delete report.reason;
	const properties = run(process.execPath, ["tests/properties/run.mjs"]);
	// Mutation testing changes production source in Stryker's sandbox and runs the same corpus.
	// The sandbox must never overwrite evidence from the original code's property checks.
	const mutate = () =>
		run(process.execPath, [
			resolve("node_modules/@stryker-mutator/core/bin/stryker.js"),
			"run",
			"tests/properties/stryker.config.mjs",
		]);
	const survivors = () => {
		const path = resolve(evidence, "mutation.json");
		if (!existsSync(path))
			throw new Error("Mutation testing did not produce a result");
		return Object.entries(JSON.parse(readFileSync(path, "utf8")).files).flatMap(
			([file, entry]) =>
				entry.mutants
					.filter((mutant) =>
						["Survived", "NoCoverage"].includes(mutant.status),
					)
					.map((mutant) =>
						JSON.stringify([
							file,
							mutant.mutatorName,
							mutant.location,
							mutant.replacement,
						]),
					),
		);
	};
	report.mutation = "skipped";
	report.status = properties ? "passed" : "failed";
	if (properties) {
		report.mutation = "passed";
		if (!mutate()) {
			const previous = survivors();
			if (!previous.length)
				throw new Error("Mutation runner failed before scoring the tests");
			writeFileSync(
				resolve(evidence, "first-survivors.json"),
				JSON.stringify(previous),
			);
			const retryPassed = mutate();
			const reproduced = retryPassed
				? []
				: survivors().filter((mutant) => previous.includes(mutant));
			report.mutation = reproduced.length ? "failed" : "unconfirmed";
			if (reproduced.length) report.status = "failed";
		}
	}
}
writeFileSync(
	resolve(evidence, "summary.json"),
	JSON.stringify(report, null, 2),
);
console.log(JSON.stringify(report));
if (report.status === "failed") process.exitCode = 1;
