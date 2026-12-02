import { createHash } from "node:crypto";
import type { RuntimeOperationFactV2 } from "@agent-infra/contracts/runtime";
import { expect, it, vi } from "vitest";
import {
	piPaseoTurnText,
	piPaseoWorkspaceReadFacts,
} from "./pi-paseo-workspace-read.js";
import { piPublishedSkillsPrefix } from "./pi-tools.js";

it("drops only the companion's private image preview for a completed native Read", () => {
	const temp = "/state/session/tmp";
	const preview = `\n\n![Image](file://${temp}/paseo-attachments-hp9Xqt/${"a".repeat(64)}.png)\n\n`;
	const otherSession = preview.replace("/session/", "/previous/");
	const otherMime = preview.replace(".png)", ".jpg)");
	const text = (value: string) => ({
		type: "assistant_message" as const,
		text: value,
	});
	const image = {
		type: "tool_call" as const,
		name: "read",
		callId: "1",
		status: "completed" as const,
		error: null,
		detail: {
			type: "read" as const,
			filePath: "chart",
			content: "Read image file [image/png]\n[image]",
		},
	};
	expect(
		piPaseoTurnText(
			[
				text(preview),
				image,
				text(otherMime + otherSession),
				text(`before${preview}after${preview}`),
			],
			temp,
		),
	).toBe(`${preview}${otherMime}${otherSession}beforeafter${preview}`);
	expect(piPaseoTurnText([image, text(preview)])).toBe(preview);
	expect(
		piPaseoTurnText(
			[
				{ ...image, detail: { ...image.detail, content: "report text" } },
				text(preview),
			],
			temp,
		),
	).toBe(preview);
});

it("journals only the bound native workspace Read and settles a lost result on its original attempt", async () => {
	const recordOperationFact = vi.fn<
		(fact: RuntimeOperationFactV2) => Promise<void>
	>(async () => {});
	const update = vi.fn(async () => {});
	const skillReads = new Set<string>();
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
		skillReads,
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
	reads.observe("turn", {
		...item("skill-raw", "running", ""),
		detail: {
			type: "unknown",
			input: { path: `${piPublishedSkillsPrefix}weekly/SKILL.md`, offset: "1" },
			output: null,
		},
	});
	reads.observe(
		"turn",
		item("skill", "running", `@${piPublishedSkillsPrefix}weekly/SKILL.md`),
	);
	reads.observe(
		"turn",
		item("file", "running", "notes.txt"),
		"2026-11-28T12:01:00.000Z",
	);
	reads.observe(
		"turn",
		item("file", "running", "notes.txt"),
		"2026-11-28T12:01:00.000Z",
	);
	await reads.reconcile("turn");
	expect(recordOperationFact.mock.calls.map(([fact]) => fact.phase)).toEqual([
		"started",
	]);
	expect(update).toHaveBeenCalledOnce();
	skillReads.add(createHash("sha256").update("skill").digest("hex"));
	skillReads.add(createHash("sha256").update("skill-raw").digest("hex"));
	reads.observe(
		"turn",
		item("skill", "completed", `@${piPublishedSkillsPrefix}weekly/SKILL.md`),
	);
	reads.observe("turn", item("file", "completed", "notes.txt"));
	reads.observe("turn", item("file", "completed", "notes.txt"));
	reads.observe(
		"turn",
		item("lost", "running", "second.txt"),
		"2026-11-28T12:02:00.000Z",
	);
	await reads.reconcile("turn");
	reads.observe(
		"turn",
		item(
			"unconfirmed",
			"running",
			`file://${piPublishedSkillsPrefix}other/SKILL.md`,
		),
	);
	reads.observe(
		"turn",
		item(
			"unconfirmed",
			"completed",
			`file://${piPublishedSkillsPrefix}other/SKILL.md`,
		),
	);
	await reads.reconcile("turn");
	expect(await reads.close()).toBe(true);
	expect(await reads.close()).toBe(false);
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

it("recovers confirmed and interrupted truncated Reads with a published Skill", async () => {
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
		new Set(),
	);
	const start = "2026-11-28T13:26:09.800Z";
	const end = "2026-11-28T13:26:09.824Z";
	const partial = {
		type: "tool_call" as const,
		name: "read",
		callId: "partial",
		detail: { type: "unknown" as const, input: {}, output: null },
	};
	const running = { ...partial, status: "running" as const, error: null };
	const failed = {
		...partial,
		status: "failed" as const,
		error: "Missing path",
	};
	reads.observe("other", { ...running, callId: "foreign" }, start);
	reads.observe("turn", { ...failed, name: "unidentified" }, end);
	reads.observe("turn", running, start);
	reads.observe("turn", failed, end);
	reads.observe("turn", { ...failed, callId: "page-only" }, end);
	await reads.reconcile("turn");
	reads.observe("turn", running, start);
	reads.observe("turn", failed, end);
	reads.observe("turn", { ...failed, callId: "page-only" }, end);
	await reads.reconcile("turn");
	const lost = { ...running, callId: "lost" };
	reads.observe("turn", lost, start);
	await reads.reconcile("turn");
	expect(recordOperationFact).toHaveBeenCalledTimes(5);
	expect(update).toHaveBeenLastCalledWith({
		type: "tool",
		payload: {
			name: "Read",
			phase: "started",
			toolCallId: createHash("sha256").update(lost.callId).digest("hex"),
		},
	});
	reads.observe("turn", lost, start);
	await reads.reconcile("turn");
	expect(await reads.close()).toBe(true);
	expect(await reads.close()).toBe(false);
	const facts = recordOperationFact.mock.calls.map(([fact]) => fact);
	expect(
		facts.map((fact) => [fact.phase, fact.startedAt, fact.finishedAt]),
	).toEqual([
		["started", start, undefined],
		["failed", start, end],
		["started", undefined, undefined],
		["failed", undefined, end],
		["started", start, undefined],
		["unknown", start, undefined],
	]);
	expect(facts[1]).toMatchObject({
		operationRef: facts[0]?.operationRef,
		attemptRef: facts[0]?.attemptRef,
		failureCode: "operation_failed",
	});
	expect(facts[3]).toMatchObject({
		operationRef: facts[2]?.operationRef,
		attemptRef: facts[2]?.attemptRef,
		failureCode: "operation_failed",
	});
	expect(facts[5]).toEqual({
		...facts[4],
		phase: "unknown",
		failureCode: "recovery_unconfirmed",
	});
	expect(update.mock.calls).toHaveLength(5);
});

it("records an observed native grep only for the bound Turn and retains its identity", async () => {
	const recordOperationFact = vi.fn<
		(fact: RuntimeOperationFactV2) => Promise<void>
	>(async () => {});
	const reads = piPaseoWorkspaceReadFacts({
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
		update: vi.fn(),
	});
	const grep = {
		type: "tool_call",
		name: "grep",
		callId: "native-grep",
		status: "running",
		error: null,
		detail: {
			type: "search",
			toolName: "grep",
			query: "private synthetic query",
			content: "private synthetic result",
		},
	} as const;
	reads.observe("other", { ...grep, callId: "foreign" });
	reads.observe("turn", grep);
	await reads.reconcile("turn");
	const result = { ...grep, status: "completed" as const };
	reads.observe("turn", result);
	reads.observe("turn", result);
	reads.observe("turn", { ...grep, callId: "early-failure", status: "failed" });
	await reads.reconcile("turn");
	reads.observe("turn", grep);
	await reads.reconcile("turn");
	expect(await reads.close()).toBe(false);
	const facts = recordOperationFact.mock.calls.map(([fact]) => fact);
	expect(
		facts.map((fact) => [fact.kind === "tool" && fact.toolId, fact.phase]),
	).toEqual([
		["Grep", "started"],
		["Grep", "completed"],
		["Grep", "failed"],
	]);
	expect(facts[1]).toMatchObject({
		executionBoundary: "sandbox-local",
		operationRef: facts[0]?.operationRef,
		attemptRef: facts[0]?.attemptRef,
	});
	expect(facts[2]).not.toHaveProperty("startedAt");
	expect(facts[2]).not.toHaveProperty("durationMs");
	expect(JSON.stringify(facts)).not.toContain("private synthetic");
});
