import type { RuntimeOperationFactV2 } from "@agent-infra/contracts/runtime";
import { expect, it, vi } from "vitest";
import { piPaseoWorkspaceReadFacts } from "./pi-paseo-workspace-read.js";
import { piPublishedSkillsPrefix } from "./pi-tools.js";

it("journals only the bound native workspace Read and settles a lost result on its original attempt", async () => {
	const recordOperationFact = vi.fn<
		(fact: RuntimeOperationFactV2) => Promise<void>
	>(async () => {});
	const update = vi.fn(async () => {});
	const reads = piPaseoWorkspaceReadFacts(
		{
			runtimeSessionRef: "session",
			cwd: "/workspace",
			directory: "/session",
			selection: {
				schemaVersion: 1,
				modelOptionId: "primary",
				reasoningLevel: "high",
			},
			admit: async () => {},
			recordOperationFact,
			update,
		},
		true,
	);
	const item = (
		callId: string,
		status: "running" | "completed",
		filePath: string,
	) => ({
		type: "tool_call" as const,
		name: "read",
		callId,
		status,
		error: null,
		detail: { type: "read" as const, filePath },
	});
	reads.observe("other", item("other", "running", "notes.txt"));
	reads.observe(
		"turn",
		item("skill", "running", `${piPublishedSkillsPrefix}weekly/SKILL.md`),
	);
	reads.observe("turn", item("file", "running", "notes.txt"));
	reads.observe("turn", item("file", "running", "notes.txt"));
	await reads.reconcile("turn");
	reads.observe("turn", item("file", "completed", "notes.txt"));
	reads.observe("turn", item("file", "completed", "notes.txt"));
	reads.observe("turn", item("lost", "running", "second.txt"));
	await reads.reconcile("turn");
	await reads.close();
	await reads.close();
	const facts = recordOperationFact.mock.calls
		.map(([fact]) => fact)
		.filter((f) => f.kind === "tool");
	expect(facts.map((f) => [f.toolId, f.executionBoundary, f.phase])).toEqual([
		["Read", "sandbox-local", "started"],
		["Read", "sandbox-local", "completed"],
		["Read", "sandbox-local", "started"],
		["Read", "sandbox-local", "unknown"],
	]);
	expect(facts[1]).toMatchObject({
		operationRef: facts[0]?.operationRef,
		attemptRef: facts[0]?.attemptRef,
		startedAt: facts[0]?.startedAt,
	});
	expect(facts[3]).toMatchObject({
		operationRef: facts[2]?.operationRef,
		attemptRef: facts[2]?.attemptRef,
		startedAt: facts[2]?.startedAt,
		failureCode: "recovery_unconfirmed",
	});
	expect(facts[0]?.operationRef).not.toBe(facts[2]?.operationRef);
});
