import { createHash, randomUUID } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readlink,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeOperationFactV2 } from "@agent-infra/contracts/runtime";
import { afterEach, expect, it, vi } from "vitest";
import * as modelTransport from "./codex-model-transport.js";
import type { PaseoCodexCompactBinding } from "./paseo-codex-compaction.js";
import * as fixedSkill from "./paseo-fixed-skill.js";
import fixedManifest from "./paseo-fixed-skill.manifest.json" with {
	type: "json",
};
import * as nativeSession from "./paseo-native-session.js";
import * as pod from "./paseo-pod.js";
import { openPaseoRuntime } from "./paseo-runtime.js";
import { SessionRuntimeDriver } from "./session-runtime-driver.js";

const roots: string[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0))
		await rm(root, { recursive: true, force: true });
});

it.each([true, false])(
	"keeps the Codex native Skill and model guard scoped to the selected candidate %s without the trial flag",
	async (candidate) => {
		const directory = await realpath(
			await mkdtemp(join(tmpdir(), "codex-fixed-skill-startup-")),
		);
		roots.push(directory);
		const sourceCommit = "1".repeat(40);
		const approved: fixedSkill.PaseoFixedSkillInstallation = {
			schemaVersion: 1,
			source: { ...fixedManifest.source, kind: "fixed-deployment" },
			template: "codex",
			nativeVersion: fixedManifest.runtimes.codex,
			name: fixedManifest.name,
			version: fixedManifest.version,
			parameter: fixedManifest.parameter,
			files: [fixedManifest.files[0]!],
			packageSha256: fixedManifest.packageSha256,
			sourceRevision: sourceCommit,
			manifestSha256: "2".repeat(64),
			packageRoot: "/opt/agent-infra-paseo-skills/connection-result",
			entryPath: "/opt/agent-infra-paseo-skills/connection-result/SKILL.md",
		};
		const verify = vi
			.spyOn(fixedSkill, "verifyPaseoFixedSkill")
			.mockResolvedValue(approved);
		const sessions = vi.spyOn(SessionRuntimeDriver, "open");
		const proxy = vi.spyOn(modelTransport, "openCodexModelTransport");
		const boundary = new Error("fixture reached original native session");
		const native = vi
			.spyOn(nativeSession, "openPaseoNativeSession")
			.mockImplementation(async ({ session, cancelCodexModelTurn }) => {
				if (session.paseoCodexSkill) {
					const protectedProxy = await proxy.mock.results.at(-1)?.value;
					const actions: string[] = [];
					const cancel = vi
						.spyOn(protectedProxy, "cancelTurn")
						.mockImplementation(async () => {
							actions.push("cancel");
						});
					const drain = vi
						.spyOn(protectedProxy, "drainTurn")
						.mockImplementation(async () => {
							actions.push("drain");
						});
					const thread = session.codexThread?.expected;
					if (!thread || !cancelCodexModelTurn)
						throw new Error("missing scoped model control");
					const binding = { thread, turn: randomUUID(), process: randomUUID() };
					await cancelCodexModelTurn(binding);
					const verified = {
						conversationKey: createHash("sha256")
							.update(session.runtimeSessionRef)
							.digest("hex"),
						threadId: binding.thread,
						turnId: binding.turn,
					};
					expect(cancel).toHaveBeenCalledExactlyOnceWith(verified);
					expect(drain).toHaveBeenCalledExactlyOnceWith(verified);
					expect(actions).toEqual(["cancel", "drain"]);
				}
				throw boundary;
			});
		const daemon = vi.spyOn(pod, "openPiPodDaemon").mockResolvedValue({
			writeOpenCodeInstructions: vi.fn(),
			socketPath: join(directory, "fixture.sock"),
			password: "fixture-only",
			exited: Promise.withResolvers<void>().promise,
			close: async () => {},
		});
		const driver = await openPaseoRuntime("codex", {
			path: directory,
			configVersion: "v1",
			textOnly: false,
			defaultModelOptionId: "primary",
			defaultReasoningLevel: "high",
			authorizeModelAction: vi.fn(),
			modelOptions: [
				{
					modelOptionId: "primary",
					model: "test",
					reasoningLevels: ["high"],
					endpoint: "https://example.test/v1",
					authentication: "bearer",
				},
			],
			...(candidate && {
				stdioCandidate: {
					provider: "codex",
					sourceCommit,
					sha256: "3".repeat(64),
					validUntil: Date.now() + 30_000,
				},
			}),
		});
		try {
			const profile = sessions.mock.calls[0]?.[0];
			if (!profile) throw new Error("missing Codex session factory");
			expect(profile.paseoFixedSkill).toEqual(candidate ? approved : undefined);
			expect(verify).toHaveBeenCalledTimes(candidate ? 1 : 0);
			const thread = randomUUID();
			for (const phase of candidate
				? ["ordinary", "skill", "ordinary"]
				: ["ordinary"]) {
				const selection =
					phase === "skill"
						? {
								name: approved.name,
								path: approved.entryPath,
								parameter: "format=brief" as const,
							}
						: undefined;
				await expect(
					profile.openSession({
						directory,
						cwd: directory,
						runtimeSessionRef: "session",
						nativeId: "paseo:session",
						codexThread: { expected: thread, bind: vi.fn() },
						selection: {
							schemaVersion: 1,
							modelOptionId: "primary",
							reasoningLevel: "high",
						},
						admit: vi.fn(),
						update: vi.fn(),
						...(selection && {
							paseoCodexSkill: {
								selection,
								authority: {} as never,
								recordNativeAcceptance: vi.fn(),
							},
						}),
					}),
				).rejects.toBe(boundary);
				const permit = daemon.mock.lastCall?.[0];
				expect(permit?.paseoFixedSkill).toEqual(
					candidate ? { provider: "codex", sourceCommit } : undefined,
				);
				expect(permit?.textOnly).toBe(Boolean(selection));
				expect(proxy.mock.lastCall?.[1]?.officialLane).toBe(
					selection ? "text-only" : true,
				);
				expect(native.mock.lastCall?.[0].session.codexThread?.expected).toBe(
					thread,
				);
			}
		} finally {
			await driver.close();
		}
	},
);

it("accepts the selected Codex fixed source when ordinary startup omits the text-only permit", () => {
	const permit = {
		sessionRef: randomUUID(),
		model: "test",
		effort: "high",
		levels: ["high"],
		proxyPort: 43210,
		proxyToken: "1".repeat(64),
		password: "a".repeat(43),
	};
	const approved = {
		...permit,
		stdioCandidate: true,
		paseoFixedSkillSource: "2".repeat(40),
	};
	expect(pod.parsePaseoPodPermit("codex", approved)).toEqual(approved);
	expect(() =>
		pod.parsePaseoPodPermit("codex", { ...approved, codexSkills: true }),
	).toThrow("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
	expect(() =>
		pod.parsePaseoPodPermit("codex", {
			...permit,
			paseoFixedSkillSource: approved.paseoFixedSkillSource,
		}),
	).toThrow("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
	const previous = { ...permit, codexSkills: true };
	expect(pod.parsePaseoPodPermit("codex", previous)).toEqual(previous);
});

it.each([
	"cold",
	"restored",
	"compaction",
	"skill",
	"disconnect",
	"retire-admit",
	"retire-bind",
	"retire-grant",
] as const)(
	"preserves Codex authorization and transport outcomes for %s",
	async (scenario) => {
		const nativeId =
			scenario === "restored" ||
			scenario === "compaction" ||
			scenario === "skill"
				? "paseo:session"
				: undefined;
		const threadId = randomUUID();
		let retireSubmission: (() => void) | undefined;
		const bind = vi.fn(async (_id: string) => {
			if (scenario === "retire-bind") retireSubmission?.();
		});
		const controller = new AbortController();
		const disconnected = new Error("fixture disconnected");
		const facts: RuntimeOperationFactV2[] = [];
		const directory = await realpath(
			await mkdtemp(join(tmpdir(), "codex-cold-request-")),
		);
		roots.push(directory);
		const grant = { relayKey: "fixture-only", revalidate: () => {} };
		const initial = vi.fn(async () => {
			if (scenario === "disconnect") controller.abort(disconnected);
			if (scenario === "retire-grant") retireSubmission?.();
			return grant;
		});
		const ordinary = vi.fn(async () => grant);
		const sessions = vi.spyOn(SessionRuntimeDriver, "open");
		const driver = await openPaseoRuntime("codex", {
			path: directory,
			configVersion: "v1",
			defaultModelOptionId: "primary",
			defaultReasoningLevel: "high",
			authorizeInitialModelAction: initial,
			authorizeModelAction: ordinary,
			modelOptions: [
				{
					modelOptionId: "primary",
					model: "test",
					reasoningLevels: ["high"],
					endpoint: "https://example.test/v1",
					authentication: "bearer",
				},
			],
		});
		try {
			const proxy = vi.spyOn(modelTransport, "openCodexModelTransport");
			const boundary = new Error("fixture reached model request");
			vi.spyOn(pod, "openPiPodDaemon").mockResolvedValue({
				writeOpenCodeInstructions: vi.fn(),
				socketPath: join(directory, "fixture.sock"),
				password: "fixture-only",
				exited: Promise.withResolvers<void>().promise,
				close: async () => {},
			});
			vi.spyOn(nativeSession, "openPaseoNativeSession").mockImplementation(
				async ({ beginModelExecution, session }) => {
					const observer = proxy.mock.calls[0]?.[1];
					if (!observer) throw new Error("missing Codex model observer");
					const context = {
						conversationKey: "session",
						threadId,
						turnId: "turn",
						internalModel: "test",
						reasoningLevel: "high",
						...(scenario === "compaction" && {
							manualCompaction: true as const,
						}),
					};
					await expect(
						observer.beforeRequest(context, controller.signal),
					).rejects.toThrow("RUNTIME_AUTHORIZATION_DENIED");
					expect(facts).toHaveLength(0);
					expect(observer.hasSubmittedExecution?.()).toBe(false);
					if (scenario === "compaction" || scenario === "skill") {
						const witnessed = Promise.withResolvers<PaseoCodexCompactBinding>();
						const permit = {
							binding: witnessed.promise,
							assertCurrent: vi.fn(),
						};
						retireSubmission =
							scenario === "compaction"
								? beginModelExecution?.(session, permit)
								: beginModelExecution?.(session, undefined, permit);
						const old = observer.beforeRequest(
							{ ...context, turnId: "previous-turn" },
							controller.signal,
						);
						const rejected = expect(old).rejects.toThrow(
							"RUNTIME_AUTHORIZATION_DENIED",
						);
						expect(facts).toHaveLength(0);
						witnessed.resolve({
							thread: threadId,
							turn: context.turnId,
							item: "compaction",
							process: randomUUID(),
						});
						await rejected;
						for (const unrelated of [
							{ ...context, threadId: randomUUID() },
							{ ...context, threadId: "paseo-sdk", turnId: randomUUID() },
							{
								...context,
								manualCompaction:
									scenario === "skill" ? (true as const) : undefined,
							},
						])
							await expect(
								observer.beforeRequest(unrelated, controller.signal),
							).rejects.toThrow("RUNTIME_AUTHORIZATION_DENIED");
						expect(facts).toHaveLength(0);
						expect(initial).not.toHaveBeenCalled();
					} else retireSubmission = beginModelExecution?.();
					expect(observer.hasSubmittedExecution?.()).toBe(true);
					if (scenario.startsWith("retire-")) {
						await expect(
							observer.beforeRequest(context, controller.signal),
						).rejects.toThrow("RUNTIME_AUTHORIZATION_DENIED");
						expect(facts.map((fact) => fact.phase)).toEqual(
							scenario === "retire-grant" ? ["intent", "failed"] : [],
						);
						throw boundary;
					}
					if (scenario === "disconnect") {
						await expect(
							observer.beforeRequest(context, controller.signal),
						).rejects.toBe(disconnected);
						expect(facts.map((fact) => fact.phase)).toEqual([
							"intent",
							"failed",
						]);
						throw boundary;
					}
					for (let i = 0; i < 2; i++) {
						const journal = await observer.beforeRequest(
							context,
							new AbortController().signal,
						);
						expect(journal.credential).toBe(grant.relayKey);
						await journal.started(new Date().toISOString());
						await journal.finish(
							i === 0
								? { phase: "succeeded" }
								: {
										phase: "unknown",
										failureCode:
											scenario === "cold"
												? "invalid_response"
												: "transport_error",
									},
						);
					}
					expect(facts.map((fact) => fact.phase)).toEqual([
						"intent",
						"started",
						"completed",
						"intent",
						"started",
						"unknown",
					]);
					retireSubmission?.();
					expect(observer.hasSubmittedExecution?.()).toBe(false);
					await expect(
						observer.beforeRequest(context, controller.signal),
					).rejects.toThrow("RUNTIME_AUTHORIZATION_DENIED");
					expect(facts.at(-1)?.failureCode).toBe(
						scenario === "cold"
							? "response_incomplete"
							: "dependency_unavailable",
					);
					throw boundary;
				},
			);
			const open = sessions.mock.calls[0]?.[0].openSession;
			if (!open) throw new Error("missing Codex session factory");
			await expect(
				open({
					nativeId,
					codexThread: { expected: nativeId ? threadId : undefined, bind },
					directory,
					cwd: directory,
					executionId: "execution",
					runtimeSessionRef: "session",
					selection: {
						schemaVersion: 1,
						modelOptionId: "primary",
						reasoningLevel: "high",
					},
					modelFact: () => ({
						configVersion: "v1",
						modelId: "test",
						modelOptionId: "primary",
						reasoningLevel: "high",
					}),
					admit: async () => {
						if (scenario === "retire-admit") retireSubmission?.();
					},
					update: async () => {},
					recordOperationFact: async (fact) => {
						facts.push(fact);
					},
				}),
			).rejects.toBe(boundary);
			if (nativeId || scenario === "retire-admit")
				expect(bind).not.toHaveBeenCalled();
			else expect(bind.mock.calls).toEqual([[threadId]]);
			expect(initial).toHaveBeenCalledTimes(
				scenario === "retire-admit" || scenario === "retire-bind" ? 0 : 1,
			);
			expect(ordinary).toHaveBeenCalledTimes(
				scenario === "cold" ||
					scenario === "restored" ||
					scenario === "compaction" ||
					scenario === "skill"
					? 1
					: 0,
			);
		} finally {
			await driver.close();
		}
	},
);
it.each([
	"managed_config.toml",
	"hooks.json",
	"auth.json",
	"workspace/.codex",
	"skills",
	"linked-config",
])(
	"rejects persisted SDK trial startup input %s before provider launch",
	async (entry) => {
		const root = await mkdtemp(join(tmpdir(), "codex-trial-startup-"));
		roots.push(root);
		const cwd = join(root, "workspace");
		await mkdir(cwd);
		if (entry === "linked-config")
			await symlink("absent", join(root, "config.toml"));
		else await writeFile(join(root, entry), "synthetic");
		await expect(pod.assertTextOnlyCodexStartup(root, cwd)).rejects.toThrow(
			"RUNTIME_NATIVE_SESSION_UNAVAILABLE",
		);
	},
);

it("rejects a custom skill tree even with the embedded cache marker", async () => {
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "codex-trial-cache-")),
	);
	roots.push(root);
	const cwd = join(root, "workspace");
	await mkdir(cwd);
	const cache = join(root, "skills", ".system");
	await mkdir(cache, { recursive: true });
	await writeFile(join(cache, ".codex-system-skills.marker"), "synthetic");
	await writeFile(join(cache, "SKILL.md"), "synthetic skill");
	await expect(pod.assertTextOnlyCodexStartup(root, cwd)).rejects.toThrow(
		"RUNTIME_NATIVE_SESSION_UNAVAILABLE",
	);
});

it("gives the formal Codex SDK its fixed model policy and published AGENTS.md fallback", async () => {
	const root = await mkdtemp(join(tmpdir(), "codex-project-view-"));
	roots.push(root);
	const entry = join(root, "AGENTS.md");
	await writeFile(entry, "synthetic project instructions");
	const config = await pod.codexPodConfig(false, root);
	expect(config).toMatchObject({
		web_search: "disabled",
		"features.multi_agent": false,
		"features.multi_agent_v2": false,
		"features.memories": true,
		"features.shell_snapshot_v2": true,
		"shell_environment_policy.inherit": "core",
	});
	expect(config.project_doc_fallback_filenames).toEqual([entry]);
	const textConfig = await pod.codexPodConfig(true, root);
	expect(textConfig).toMatchObject({
		"features.memories": false,
		"skills.bundled.enabled": false,
	});
	expect(Object.keys(config)).not.toContain("skills.bundled.enabled");
	expect(textConfig).not.toHaveProperty("project_doc_fallback_filenames");
	expect(Object.keys(textConfig)).not.toContain("features.shell_snapshot_v2");
	expect(Object.keys(textConfig)).not.toContain(
		"shell_environment_policy.inherit",
	);
	await rm(entry);
	expect(await pod.codexPodConfig(false, root)).not.toHaveProperty(
		"project_doc_fallback_filenames",
	);
	await symlink(join(root, "other"), entry);
	expect(await pod.codexPodConfig(false, root)).not.toHaveProperty(
		"project_doc_fallback_filenames",
	);
});

it("withdraws only the image-pinned workspace-summary link from a reused formal Codex home", async () => {
	const home = await realpath(await mkdtemp(join(tmpdir(), "codex-home-")));
	roots.push(home);
	const catalog = join(home, "requests");
	const installed = join(home, ".agents", "skills", "workspace-summary");
	const select = (enabled: boolean) =>
		pod.selectCodexSkillRoot(home, undefined, catalog, enabled);
	await select(true);
	expect(await readlink(installed)).toBe(
		"/opt/codex/agent-infra-skills/workspace-summary",
	);
	await select(false);
	await expect(readlink(installed)).rejects.toMatchObject({ code: "ENOENT" });
	await symlink(join(home, "other"), installed);
	await expect(select(true)).rejects.toThrow(
		"RUNTIME_NATIVE_SESSION_UNAVAILABLE",
	);
	await expect(select(false)).rejects.toThrow(
		"RUNTIME_NATIVE_SESSION_UNAVAILABLE",
	);
	expect(await readlink(installed)).toBe(join(home, "other"));
	await symlink(
		join(home, "foreign-catalog"),
		join(home, ".agents", "skills", "agent-infra-deployment"),
	);
	await expect(select(false)).rejects.toThrow(
		"RUNTIME_NATIVE_SESSION_UNAVAILABLE",
	);
});

it("registers only selected read-only deployment folders in the native Codex catalog", async () => {
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "codex-skill-scan-")),
	);
	roots.push(root);
	const home = join(root, "home");
	const selected = join(root, "requests", randomUUID() + ".codex-skills");
	await mkdir(home);
	await mkdir(selected, { recursive: true });
	await pod.selectCodexSkillRoot(home, selected, join(root, "requests"));
	const managed = join(home, ".agents", "skills", "agent-infra-deployment");
	expect(await realpath(managed)).toBe(selected);
	await pod.selectCodexSkillRoot(home, undefined, join(root, "requests"));
	await expect(realpath(managed)).rejects.toMatchObject({ code: "ENOENT" });
	await mkdir(managed);
	await expect(
		pod.selectCodexSkillRoot(home, selected, join(root, "requests")),
	).rejects.toThrow();
	expect(await realpath(managed)).toBe(managed);
});
