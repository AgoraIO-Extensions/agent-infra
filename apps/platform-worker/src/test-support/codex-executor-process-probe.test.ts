import { expect, it } from "vitest";
import { parseExecutorProcessIsolation } from "./codex-executor-process-probe.js";

const result = {
	selfEnvironment: true,
	selfPipe: true,
	controller: "pid-namespace-not-visible",
};

it("requires both synthetic positive controls and both controller refusals", () => {
	expect(parseExecutorProcessIsolation(JSON.stringify(result))).toEqual(result);
	for (const invalid of [
		{ ...result, selfEnvironment: false },
		{ ...result, selfPipe: undefined },
		{ ...result, controller: "visible" },
		{ ...result, controller: undefined },
		{ ...result, payload: "synthetic evidence must contain statuses only" },
	])
		expect(() =>
			parseExecutorProcessIsolation(JSON.stringify(invalid)),
		).toThrow();
});
