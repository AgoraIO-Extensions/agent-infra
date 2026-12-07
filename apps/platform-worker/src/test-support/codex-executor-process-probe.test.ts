import { expect, it } from "vitest";
import {
	controllerCanaryReady,
	parseExecutorProcessIsolation,
} from "./codex-executor-process-probe.js";

it("waits for the complete controller identity line before accepting the start tick", () => {
	const line = "executor-controller-canary 21 pid:[12345] 817349";
	expect(controllerCanaryReady.exec(line.slice(0, -2))).toBeNull();
	expect(controllerCanaryReady.exec(line)).toBeNull();
	expect(controllerCanaryReady.exec(`${line} unexpected\n`)).toBeNull();
	expect(controllerCanaryReady.exec(`${line}\n`)?.slice(1)).toEqual([
		"21",
		"pid:[12345]",
		"817349",
	]);
});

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
