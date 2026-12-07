import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	access,
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import {
	claudeCommand,
	claudeNativeFixture,
} from "./claude-native.test-support.js";
import * as claudeQueryModule from "./claude-query.js";
import {
	type ClaudeNativeCommandReadContext,
	ClaudeRuntimeDriver,
	claudeNativeQuerySettings,
	claudeNativeSkillLaunchOptions,
	normalizeClaudeUncertainConnectionOperations,
	parseClaudeNativeCommands,
} from "./claude-runtime-driver.js";
import type {
	RuntimeExternalActionAuthorization,
	RuntimeNativeCommandCommandV1,
	RuntimeNativeCommandCommandV2,
	RuntimeNativeMetadataReadContextV1,
	RuntimeNativeSkillCommandV1,
} from "./driver.js";
import { DurableJsonFile } from "./durable-json.js";
import { DynamicConnectionRefusalV1 } from "./dynamic-connection.js";
import { runtimeAuthorizationDenied } from "./runtime-authorization.js";
import {
	type RuntimeFileBridgePortV1,
	RuntimeFileInputRejectedError,
} from "./runtime-file-bridge.js";
import type { RuntimeFilesystemSkillDirectoryV1 } from "./skill-hub-directory.js";

const commandRead = (
	nativeSessionRef = "missing",
): ClaudeNativeCommandReadContext => ({
	nativeSessionRef,
	signal: new AbortController().signal,
	expiresAt: Date.now() + 10_000,
	assertCurrent: () => {},
	revalidate: async () => {},
});

const metadataRead = (
	nativeSessionRef: string,
): RuntimeNativeMetadataReadContextV1 => ({
	nativeSessionRef,
	signal: new AbortController().signal,
	expiresAt: Date.now() + 10_000,
	assertCurrent: () => ({
		principal: { kind: "user", id: "reader-1" },
		scope: {
			agentId: "agent-a",
			conversationId: "conversation-a",
			executionId: "execution-a",
			sessionGeneration: 1,
		},
	}),
	revalidate: async () => ({
		principal: { kind: "user", id: "reader-1" },
		scope: {
			agentId: "agent-a",
			conversationId: "conversation-a",
			executionId: "execution-a",
			sessionGeneration: 1,
		},
	}),
});

const attachmentCommand = {
	schemaVersion: 2 as const,
	kind: "submit-turn" as const,
	agentId: "agent-file",
	conversationId: "conversation-file",
	sessionGeneration: 1,
	executionId: "execution-file",
	turnId: "turn-file",
	operationId: "operation-file",
	selection: {
		schemaVersion: 1 as const,
		modelOptionId: "primary",
		reasoningLevel: "high",
	},
	input: { text: "inspect", attachments: ["file-1"] },
};

const nativeSkillCommand = (
	overrides: Partial<RuntimeNativeSkillCommandV1> = {},
): RuntimeNativeSkillCommandV1 => ({
	schemaVersion: 1,
	kind: "native-capability",
	operationId: "operation-skill",
	agentId: "agent-skill",
	conversationId: "conversation-skill",
	executionId: "execution-skill",
	turnId: "turn-skill",
	sessionGeneration: 1,
	nativeSessionRef: "native-skill",
	capabilityId: "a".repeat(64),
	directoryRevision: "b".repeat(64),
	packageDigest: "b".repeat(64),
	manifestDigest: "c".repeat(64),
	parameters: "summarize files",
	parametersDigest: "c".repeat(64),
	capabilityName: "workspace-summary",
	capabilitySourceVersion: "1.0.0",
	...overrides,
});

it("keeps Claude native Skill loading disabled without a verified Applied root", () => {
	const metadataOnly: RuntimeFilesystemSkillDirectoryV1 = {
		generationId: "a".repeat(64),
		findSkills: () => [],
		readSkill: async () => new Uint8Array(),
	};
	expect(claudeNativeSkillLaunchOptions()).toEqual({});
	expect(claudeNativeSkillLaunchOptions(metadataOnly)).toEqual({});
});

it("keeps Claude Query setting sources empty", () => {
	expect(claudeNativeQuerySettings()).toEqual({ settingSources: [] });
});

it("enables Claude native Skill loading only after the Applied root verifies", async () => {
	const root = await mkdtemp(join(tmpdir(), "claude-applied-skills-"));
	const skillPath = join(root, ".agents/skills/workspace-summary/SKILL.md");
	await mkdir(dirname(skillPath), { recursive: true });
	await writeFile(skillPath, "# workspace summary\n");
	const nativeSkillPaths = vi.fn(() => [skillPath]);
	const directory: RuntimeFilesystemSkillDirectoryV1 = {
		generationId: "a".repeat(64),
		nativeRoot: root,
		nativeSkillPaths,
		findSkills: () => [
			{
				schemaVersion: 1,
				name: "workspace-summary",
				version: "1.0.0",
				packageDigest: "b".repeat(64),
				manifestDigest: "c".repeat(64),
				targetPath: ".agents/skills/workspace-summary",
				readOnly: true,
			},
		],
		readSkill: async () => new Uint8Array(),
	};

	try {
		expect(claudeNativeSkillLaunchOptions(directory)).toEqual({
			additionalDirectories: [root],
			skills: ["workspace-summary"],
		});
		expect(nativeSkillPaths).toHaveBeenCalledOnce();
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

it("projects Claude Native compact as a V2 state-changing command on the original loaded Session", async () => {
	const fixture = await claudeNativeFixture();
	try {
		await fixture.restart({
			...fixture.options,
			authorizeModelAction: async () => ({
				relayKey: "synthetic-frozen-relay-key",
			}),
		});
		const execution = claudeCommand("v2-catalog");
		const accepted = await fixture.driver.execute(execution);
		await fixture.settled(accepted.nativeSessionRef, execution.executionId);
		expect(
			await fixture.driver.readNativeMetadataV2(
				"commands",
				metadataRead(accepted.nativeSessionRef),
			),
		).toMatchObject({
			selector: "commands",
			projectionVersion: 2,
			capabilities: [
				{
					schemaVersion: 2,
					name: "compact",
					effect: "state_changing",
					parameters: [],
				},
			],
		});
	} finally {
		await fixture.close();
	}
}, 30_000);

it("survives a live business deadline change and reads the unsent refusal after reopening", async () => {
	const path = await mkdtemp(join(tmpdir(), "claude-compact-expiry-"));
	try {
		const { stdout } = await promisify(execFile)(
			process.execPath,
			[
				"--unhandled-rejections=strict",
				"--experimental-transform-types",
				fileURLToPath(
					new URL("./claude-compact-expiry.test-support.mjs", import.meta.url),
				),
				path,
			],
			{ timeout: 25_000 },
		);
		expect(stdout.trim()).toBe("recovered-unsent-expired-command");
	} finally {
		await rm(path, { recursive: true, force: true });
	}
}, 30_000);

it.each([
	"completed",
	"success-without-compaction-result",
	"not-enough-history",
	"auto-boundary",
	"revoked-before-send",
	"expired-before-send",
	"expired-after-admission",
	"expired-before-driver",
	"revoked-after-admission",
	"interrupted-after-terminal-write",
] as const)(
	"binds Claude Native V2 compact to the original frozen selection and authority (%s)",
	async (mode) => {
		const fixture = await claudeNativeFixture(true);
		try {
			const seed = claudeCommand("compact-seed");
			const accepted = await fixture.driver.execute(seed);
			const nativeSessionRef = accepted.nativeSessionRef;
			await fixture.settled(nativeSessionRef, seed.executionId);
			if (mode === "completed") {
				for (let index = 0; index < 3; index++) {
					const followUp = claudeCommand(`compact-history-${index}`);
					await fixture.driver.execute(followUp);
					await fixture.settled(nativeSessionRef, followUp.executionId);
				}
			}
			const selected = await fixture.driver.readNativeMetadataV2(
				"commands",
				metadataRead(nativeSessionRef),
			);
			const compact = selected.capabilities.find(
				(entry) => entry.name === "compact",
			);
			if (!compact) throw new Error("Missing compact capability");
			const command: RuntimeNativeCommandCommandV2 = {
				schemaVersion: 2,
				kind: "native-command",
				agentId: seed.agentId,
				conversationId: seed.conversationId,
				sessionGeneration: seed.sessionGeneration,
				executionId: "execution-v2-compact",
				turnId: "turn-v2-compact",
				operationId: "execution-v2-compact",
				nativeSessionRef,
				capabilityId: compact.id,
				directoryRevision: selected.revision,
				capabilityName: compact.name,
				capabilitySourceVersion: compact.source.version,
				parameters: "",
				parametersDigest: createHash("sha256").update("").digest("hex"),
				effect: "state_changing",
				selection: seed.selection,
				keyBinding: {
					purpose: "agent-default",
					subjectId: seed.agentId,
					ciphertextRef: "synthetic-frozen-relay-key-reference",
					version: 2,
				},
				authorizationRecordId: "compact-grant",
			};
			const authority = {
				principal: { kind: "user" as const, id: "reader-1" },
				scope: {
					agentId: command.agentId,
					conversationId: command.conversationId,
					executionId: command.executionId,
					sessionGeneration: command.sessionGeneration,
				},
			};
			const context = {
				nativeCommand: {
					...metadataRead(nativeSessionRef),
					assertCurrent: () => authority,
					revalidate: async () => authority,
				},
			};
			const callsBefore = fixture.calls.length;
			await expect(
				fixture.driver.execute(
					{
						...command,
						selection: { ...command.selection, modelOptionId: "option-two" },
					},
					context,
				),
			).rejects.toMatchObject({
				code: "RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED",
			});
			expect(fixture.calls).toHaveLength(callsBefore);
			if (mode === "expired-before-driver") {
				const refusal = {
					result: {
						outcome: "rejected",
						code: "RUNTIME_NATIVE_COMMAND_NOT_SUBMITTED",
						reason: "authorization_expired",
					},
				};
				await expect(
					fixture.driver.recordExpiredNativeCommand(command),
				).resolves.toMatchObject(refusal);
				await fixture.restart();
				await expect(
					fixture.driver.lookupOperation(command),
				).resolves.toMatchObject({
					state: "found",
					record: refusal,
				});
				expect(fixture.calls).toHaveLength(callsBefore);
				return;
			}
			if (mode === "revoked-before-send" || mode === "expired-before-send") {
				let confirmations = 0;
				const beforeSend = {
					nativeCommand: {
						...context.nativeCommand,
						revalidate: async () => {
							if (++confirmations === 2) {
								if (mode === "expired-before-send")
									runtimeAuthorizationDenied("operation-business-expired");
								runtimeAuthorizationDenied();
							}
							return authority;
						},
					},
				};
				const refusal = {
					result: {
						outcome: "rejected",
						code: "RUNTIME_NATIVE_COMMAND_NOT_SUBMITTED",
					},
				};
				if (mode === "expired-before-send")
					Object.assign(refusal.result, { reason: "authorization_expired" });
				const execution = fixture.driver.execute(command, beforeSend);
				await execution.catch(() => {});
				expect(confirmations).toBe(2);
				expect(fixture.calls).toHaveLength(callsBefore);
				await fixture.restart();
				expect(
					await fixture.driver.getStatus(nativeSessionRef, seed.executionId),
				).toBe("completed");
				await expect(execution).resolves.toMatchObject(refusal);
				await expect(
					fixture.driver.lookupOperation(command),
				).resolves.toMatchObject({
					state: "found",
					record: refusal,
				});
				const next = claudeCommand("after-early-refusal");
				expect((await fixture.driver.execute(next)).nativeSessionRef).toBe(
					nativeSessionRef,
				);
				await fixture.settled(nativeSessionRef, next.executionId);
				return;
			}
			if (
				mode === "revoked-after-admission" ||
				mode === "expired-after-admission" ||
				mode === "interrupted-after-terminal-write"
			) {
				let confirmations = 0;
				let assertionsAfterConfirmation = 0;
				const afterAdmission = {
					nativeCommand: {
						...context.nativeCommand,
						assertCurrent: () => {
							if (confirmations === 2 && ++assertionsAfterConfirmation === 2)
								runtimeAuthorizationDenied(
									mode === "expired-after-admission"
										? "operation-business-expired"
										: undefined,
								);
							return authority;
						},
						revalidate: async () => {
							confirmations++;
							return authority;
						},
					},
				};
				const refusal = {
					result: {
						outcome: "rejected",
						code: "RUNTIME_NATIVE_COMMAND_NOT_SUBMITTED",
					},
				};
				if (mode === "expired-after-admission")
					Object.assign(refusal.result, { reason: "authorization_expired" });
				if (mode === "interrupted-after-terminal-write") {
					const update = DurableJsonFile.prototype.update;
					const spy = vi
						.spyOn(DurableJsonFile.prototype, "update")
						.mockImplementation(async function (
							this: DurableJsonFile<unknown>,
							...args
						) {
							const value = await update.call(this, ...args);
							const journal = this.read() as {
								turns?: readonly { executionId: string; status: string }[];
							};
							if (
								journal.turns?.some(
									(turn) =>
										turn.executionId === command.executionId &&
										turn.status === "failed",
								)
							)
								throw new Error(
									"synthetic interruption after durable terminal write",
								);
							return value;
						});
					try {
						await expect(
							fixture.driver.execute(command, afterAdmission),
						).rejects.toThrow(
							"synthetic interruption after durable terminal write",
						);
					} finally {
						spy.mockRestore();
					}
				} else {
					await expect(
						fixture.driver.execute(command, afterAdmission),
					).resolves.toMatchObject(refusal);
				}
				expect(fixture.calls).toHaveLength(callsBefore);
				await fixture.restart();
				await expect(
					fixture.driver.lookupOperation(command),
				).resolves.toMatchObject({
					state: "found",
					record: refusal,
				});
				const next = claudeCommand("after-refused-compact");
				const resumed = await fixture.driver.execute(next);
				expect(resumed.nativeSessionRef).toBe(nativeSessionRef);
				await fixture.settled(nativeSessionRef, next.executionId);
				return;
			}
			if (
				mode === "success-without-compaction-result" ||
				mode === "not-enough-history" ||
				mode === "auto-boundary"
			) {
				const originalQuery = claudeQueryModule.claudeQuery;
				const query = vi
					.spyOn(claudeQueryModule, "claudeQuery")
					.mockImplementation((...args) => {
						const native = originalQuery(...args);
						const messages = native.query[Symbol.asyncIterator]();
						const wrapMessages = vi
							.spyOn(native.query, Symbol.asyncIterator)
							.mockImplementation(async function* () {
								for await (const message of messages) {
									if (
										message.type === "system" &&
										message.subtype === "compact_boundary"
									)
										continue;
									if (
										message.type === "result" &&
										message.subtype === "success"
									) {
										if (mode === "auto-boundary")
											yield {
												type: "system" as const,
												subtype: "compact_boundary" as const,
												uuid: randomUUID(),
												session_id: message.session_id,
												compact_metadata: {
													trigger: "auto" as const,
													pre_tokens: 100,
												},
											};
										yield {
											...message,
											result:
												mode === "not-enough-history"
													? "Not enough messages to compact."
													: "",
										};
									} else yield message;
								}
							});
						return {
							...native,
							close: async () => {
								wrapMessages.mockRestore();
								await native.close();
							},
						};
					});
				try {
					await fixture.driver.execute(command, context);
					const status = mode === "not-enough-history" ? "failed" : "unknown";
					await vi.waitFor(async () => {
						expect(
							await fixture.driver.getStatus(
								nativeSessionRef,
								command.executionId,
							),
						).toBe(status);
					});
					await fixture.restart();
					expect(
						await fixture.driver.getStatus(
							nativeSessionRef,
							command.executionId,
						),
					).toBe(status);
				} finally {
					query.mockRestore();
				}
				if (mode === "not-enough-history") {
					const next = claudeCommand("after-compact-no-op");
					expect((await fixture.driver.execute(next)).nativeSessionRef).toBe(
						nativeSessionRef,
					);
					await fixture.settled(nativeSessionRef, next.executionId);
				}
				return;
			}
			const first = await fixture.driver.execute(
				fixture.driver.createNativeCommandCommandV2(command),
				context,
			);
			expect(first).toMatchObject({
				schemaVersion: 2,
				keyBinding: command.keyBinding,
				selection: command.selection,
				nativeSessionRef,
				result: { outcome: "accepted" },
			});
			await fixture.settled(nativeSessionRef, command.executionId);
			const callsAfter = fixture.calls.length;
			await fixture.restart();
			await expect(
				fixture.driver.lookupOperation(command),
			).resolves.toMatchObject({
				state: "found",
				record: { schemaVersion: 2, keyBinding: command.keyBinding },
			});
			await expect(
				fixture.driver.execute(command, context),
			).resolves.toMatchObject({
				schemaVersion: 2,
				result: { outcome: "accepted" },
			});
			expect(fixture.calls).toHaveLength(callsAfter);
			const next = claudeCommand("after-successful-compact");
			expect((await fixture.driver.execute(next)).nativeSessionRef).toBe(
				nativeSessionRef,
			);
			await fixture.settled(nativeSessionRef, next.executionId);
		} finally {
			await fixture.close();
		}
	},
	30_000,
);

it("returns an empty Hub directory for a live Claude Native Session without an Applied binding", async () => {
	const fixture = await claudeNativeFixture();
	try {
		const execution = claudeCommand("no-hub");
		const accepted = await fixture.driver.execute(execution);
		await fixture.settled(accepted.nativeSessionRef, execution.executionId);
		await expect(
			fixture.driver.readNativeMetadataV1(
				"skills",
				metadataRead(accepted.nativeSessionRef),
			),
		).resolves.toMatchObject({ selector: "skills", capabilities: [] });
	} finally {
		await fixture.close();
	}
}, 30_000);

it("keeps an Applied Skill name out of Claude's command projection", async () => {
	const root = await mkdtemp(join(tmpdir(), "claude-applied-command-dedupe-"));
	const skillPath = join(root, ".agents/skills/compact/SKILL.md");
	await mkdir(dirname(skillPath), { recursive: true });
	await writeFile(skillPath, "# compact skill\n");
	const directory: RuntimeFilesystemSkillDirectoryV1 = {
		generationId: "a".repeat(64),
		nativeRoot: root,
		nativeSkillPaths: () => [skillPath],
		findSkills: () => [
			{
				schemaVersion: 1,
				name: "compact",
				version: "1.0.0",
				packageDigest: "b".repeat(64),
				manifestDigest: "c".repeat(64),
				targetPath: ".agents/skills/compact",
				readOnly: true,
			},
		],
		readSkill: async () => new Uint8Array(),
	};
	const fixture = await claudeNativeFixture();
	try {
		await fixture.restart({ ...fixture.options, skillDirectory: directory });
		const accepted = await fixture.driver.execute(claudeCommand("dedupe"));
		await fixture.settled(accepted.nativeSessionRef, "execution-dedupe");
		const metadata = await fixture.driver.readNativeMetadataV1(
			"commands",
			metadataRead(accepted.nativeSessionRef),
		);
		if (metadata.selector !== "commands")
			throw new Error("commands unavailable");
		expect(
			metadata.capabilities.some((entry) => entry.name === "compact"),
		).toBe(false);
		expect(
			(
				await fixture.driver.discoverNativeSkills(
					commandRead(accepted.nativeSessionRef),
				)
			).entries.map((entry) => entry.name),
		).toEqual(["compact"]);
	} finally {
		await fixture.close();
		await rm(root, { recursive: true, force: true });
	}
}, 30000);

it("fails closed when the Applied root cannot be revalidated", () => {
	const directory: RuntimeFilesystemSkillDirectoryV1 = {
		generationId: "a".repeat(64),
		nativeRoot: "/opt/agent-infra-skill-hub",
		nativeSkillPaths: () => {
			throw new Error("stale Applied root");
		},
		findSkills: () => [],
		readSkill: async () => new Uint8Array(),
	};

	expect(() => claudeNativeSkillLaunchOptions(directory)).toThrow(
		"Runtime Skill directory is unavailable",
	);
});

it("fails closed when verified files do not match Applied Skill metadata", () => {
	const directory: RuntimeFilesystemSkillDirectoryV1 = {
		generationId: "a".repeat(64),
		nativeRoot: "/opt/agent-infra-skill-hub",
		nativeSkillPaths: () => [
			"/opt/agent-infra-skill-hub/.agents/skills/other/SKILL.md",
		],
		findSkills: () => [
			{
				schemaVersion: 1,
				name: "workspace-summary",
				version: "1.0.0",
				packageDigest: "b".repeat(64),
				manifestDigest: "c".repeat(64),
				targetPath: ".agents/skills/workspace-summary",
				readOnly: true,
			},
		],
		readSkill: async () => new Uint8Array(),
	};

	expect(() => claudeNativeSkillLaunchOptions(directory)).toThrow(
		"Runtime Skill directory is unavailable",
	);
});

async function appliedSkillRoot() {
	const root = await mkdtemp(join(tmpdir(), "claude-applied-containment-"));
	const skillPath = join(root, ".agents/skills/workspace-summary/SKILL.md");
	await mkdir(dirname(skillPath), { recursive: true });
	await writeFile(skillPath, "# workspace summary\n");
	return { root, skillPath };
}

it.each(["../outside", "/outside"])(
	"rejects an Applied target path replacement: %s",
	async (targetPath) => {
		const { root, skillPath } = await appliedSkillRoot();
		const directory: RuntimeFilesystemSkillDirectoryV1 = {
			generationId: "a".repeat(64),
			nativeRoot: root,
			nativeSkillPaths: () => [skillPath],
			findSkills: () => [
				{
					schemaVersion: 1,
					name: "workspace-summary",
					version: "1.0.0",
					packageDigest: "b".repeat(64),
					manifestDigest: "c".repeat(64),
					targetPath,
					readOnly: true,
				},
			],
			readSkill: async () => new Uint8Array(),
		};
		try {
			expect(() => claudeNativeSkillLaunchOptions(directory)).toThrow(
				"Runtime Skill directory is unavailable",
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);

it("rejects duplicate and root-prefix-confusing native Skill paths", async () => {
	const { root, skillPath } = await appliedSkillRoot();
	const outsideRoot = await mkdtemp(`${root}-evil-`);
	const outsidePath = join(
		outsideRoot,
		".agents/skills/workspace-summary/SKILL.md",
	);
	await mkdir(dirname(outsidePath), { recursive: true });
	await writeFile(outsidePath, "outside\n");
	const entry = {
		schemaVersion: 1 as const,
		name: "workspace-summary",
		version: "1.0.0",
		packageDigest: "b".repeat(64),
		manifestDigest: "c".repeat(64),
		targetPath: ".agents/skills/workspace-summary",
		readOnly: true as const,
	};
	try {
		for (const nativeSkillPaths of [[skillPath, skillPath], [outsidePath]]) {
			const directory: RuntimeFilesystemSkillDirectoryV1 = {
				generationId: "a".repeat(64),
				nativeRoot: root,
				nativeSkillPaths: () => nativeSkillPaths,
				findSkills: () => [entry],
				readSkill: async () => new Uint8Array(),
			};
			expect(() => claudeNativeSkillLaunchOptions(directory)).toThrow(
				"Runtime Skill directory is unavailable",
			);
		}
	} finally {
		await rm(root, { recursive: true, force: true });
		await rm(outsideRoot, { recursive: true, force: true });
	}
});

async function openSkillExecutionDriver(
	skillDirectory?: RuntimeFilesystemSkillDirectoryV1,
) {
	const path = await mkdtemp(join(tmpdir(), "claude-native-skill-command-"));
	const driver = await ClaudeRuntimeDriver.open({
		path,
		configVersion: "configuration-skill",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				model: "claude-opus-5",
				reasoningLevels: ["high"],
				authentication: "bearer",
				endpoint: "http://127.0.0.1:1",
				credential: "synthetic-model-credential",
			},
		],
		...(skillDirectory ? { skillDirectory } : {}),
	});
	return { driver, path };
}

it("creates a Claude Applied Skill submit command from the verified root", async () => {
	const { root, skillPath } = await appliedSkillRoot();
	const directory: RuntimeFilesystemSkillDirectoryV1 = {
		generationId: "a".repeat(64),
		nativeRoot: root,
		nativeSkillPaths: () => [skillPath],
		findSkills: () => [
			{
				schemaVersion: 1,
				name: "workspace-summary",
				version: "1.0.0",
				packageDigest: "b".repeat(64),
				manifestDigest: "c".repeat(64),
				targetPath: ".agents/skills/workspace-summary",
				readOnly: true,
			},
		],
		readSkill: async () => new Uint8Array(),
	};
	const { driver, path } = await openSkillExecutionDriver(directory);
	try {
		expect(driver.createNativeSkillCommand(nativeSkillCommand())).toMatchObject(
			{
				kind: "submit-turn",
				operationId: "operation-skill",
				nativeSessionRef: "native-skill",
				input: {
					text: "/workspace-summary summarize files",
					attachments: [],
				},
			},
		);
		expect(() =>
			driver.createNativeSkillCommand(
				nativeSkillCommand({ packageDigest: undefined }),
			),
		).toThrow();
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
		await rm(root, { recursive: true, force: true });
	}
});

it.each([
	"missing-root",
	"unknown-skill",
	"version-mismatch",
	"stale-native-paths",
])("fails closed for Claude native Skill %s", async (failure) => {
	const rootAndPath =
		failure === "missing-root" ? undefined : await appliedSkillRoot();
	const directory = rootAndPath
		? ({
				generationId: "a".repeat(64),
				nativeRoot: rootAndPath.root,
				nativeSkillPaths: () => {
					if (failure === "stale-native-paths")
						throw new Error("stale Applied root");
					return [rootAndPath.skillPath];
				},
				findSkills: () => [
					{
						schemaVersion: 1 as const,
						name: "workspace-summary",
						version: "1.0.0",
						packageDigest: "b".repeat(64),
						manifestDigest: "c".repeat(64),
						targetPath: ".agents/skills/workspace-summary",
						readOnly: true as const,
					},
				],
				readSkill: async () => new Uint8Array(),
			} satisfies RuntimeFilesystemSkillDirectoryV1)
		: undefined;
	const { driver, path } = await openSkillExecutionDriver(directory);
	try {
		const command =
			failure === "unknown-skill"
				? nativeSkillCommand({ capabilityName: "unknown-skill" })
				: failure === "version-mismatch"
					? nativeSkillCommand({ capabilitySourceVersion: "9.9.9" })
					: nativeSkillCommand();
		expect(() => driver.createNativeSkillCommand(command)).toThrow(
			"Runtime Skill directory is unavailable",
		);
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
		if (rootAndPath)
			await rm(rootAndPath.root, { recursive: true, force: true });
	}
});

it("rejects malformed and oversized Claude native Skill parameters", async () => {
	const { root, skillPath } = await appliedSkillRoot();
	const directory: RuntimeFilesystemSkillDirectoryV1 = {
		nativeRoot: root,
		nativeSkillPaths: () => [skillPath],
		generationId: "a".repeat(64),
		findSkills: () => [
			{
				schemaVersion: 1,
				name: "workspace-summary",
				version: "1.0.0",
				packageDigest: "b".repeat(64),
				manifestDigest: "c".repeat(64),
				targetPath: ".agents/skills/workspace-summary",
				readOnly: true,
			},
		],
		readSkill: async () => new Uint8Array(),
	};
	const { driver, path } = await openSkillExecutionDriver(directory);
	try {
		for (const parameters of ["\ud800", "x".repeat(16 * 1024)]) {
			let failure: unknown;
			try {
				driver.createNativeSkillCommand(nativeSkillCommand({ parameters }));
			} catch (error) {
				failure = error;
			}
			expect(failure).toMatchObject({
				code: "RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED",
			});
		}
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
		await rm(root, { recursive: true, force: true });
	}
});

it("keeps uncertain Claude Connection operations held across restart", () => {
	const turn: Parameters<
		typeof normalizeClaudeUncertainConnectionOperations
	>[0] = {
		connectionOperations: [
			{
				callId: "11111111-1111-4111-8111-111111111111",
				alias: "mcp_abc",
				name: "connection.write",
				phase: "started" as const,
				rpcRequestId: 7,
				requestDigest: "a".repeat(64),
				consumerId: "consumer-a",
				instanceRef: "instance-a",
				credentialRevision: "revision-a",
			},
		],
	};
	normalizeClaudeUncertainConnectionOperations(turn);
	expect(turn.unknownHold).toBe(true);
	expect(turn.connectionOperations?.[0]?.phase).toBe("unknown");
});

const openAttachmentDriver = (path: string) =>
	ClaudeRuntimeDriver.open({
		path,
		configVersion: "claude-files",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				model: "claude-opus-5",
				reasoningLevels: ["high"],
				authentication: "bearer",
				endpoint: "http://127.0.0.1:1",
				credential: "synthetic-model-credential",
			},
		],
	});

const attachmentBridge = (
	descriptor: { mediaType: string; sizeBytes: number; sha256: string },
	bytes: Uint8Array,
	revalidate: () => void = () => {},
): RuntimeFileBridgePortV1 => ({
	readInput: async () => ({
		fileId: "file-1",
		descriptor: { name: "image.png", ...descriptor },
		body: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes);
				controller.close();
			},
		}),
	}),
	writeResult: async () => {
		throw new Error("unused");
	},
	revalidate,
});

it("bounds and normalizes Claude native command metadata", async () => {
	expect(
		parseClaudeNativeCommands([
			{
				name: "compact",
				description: "Compact the current session",
				argumentHint: "",
				aliases: ["shrink"],
			},
		]),
	).toEqual([
		{
			name: "compact",
			description: "Compact the current session",
			argumentHint: "",
			aliases: ["shrink"],
		},
	]);
	for (const value of [
		[
			{
				name: "compact",
				description: "",
				argumentHint: "",
			},
		],
		[
			{
				name: "compact",
				description: "one",
				argumentHint: "",
			},
			{
				name: "compact",
				description: "two",
				argumentHint: "",
			},
		],
		[
			{
				name: "compact",
				description: "one",
				argumentHint: "",
				aliases: ["\u0000"],
			},
		],
		[
			{
				name: "compact",
				description: "one",
				argumentHint: "",
				aliases: ["shrink", "shrink"],
			},
		],
		Array.from({ length: 151 }, (_, index) => ({
			name: `command-${index}`,
			description: "bounded",
			argumentHint: "",
		})),
	] as const)
		await expect(
			Promise.resolve().then(() => parseClaudeNativeCommands(value)),
		).rejects.toMatchObject({ code: "RUNTIME_NATIVE_COMMANDS_INVALID" });
});

it("rejects discovery for a missing Claude native session", async () => {
	const path = await mkdtemp(join(tmpdir(), "claude-driver-discovery-"));
	const driver = await ClaudeRuntimeDriver.open({
		path,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				model: "claude-opus-5",
				reasoningLevels: ["high"],
				authentication: "bearer",
				endpoint: "http://127.0.0.1:1",
				credential: "synthetic-model-credential",
			},
		],
	});
	try {
		await expect(
			driver.discoverNativeCommands(commandRead()),
		).rejects.toMatchObject({ code: "RUNTIME_NATIVE_SESSION_UNAVAILABLE" });
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("binds Claude native commands to the fixed SDK provenance and parameter digest", async () => {
	const path = await mkdtemp(join(tmpdir(), "claude-native-command-binding-"));
	const driver = await ClaudeRuntimeDriver.open({
		path,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				model: "claude-opus-5",
				reasoningLevels: ["high"],
				authentication: "bearer",
				endpoint: "http://127.0.0.1:1",
				credential: "synthetic-model-credential",
			},
		],
	});
	try {
		const command = {
			schemaVersion: 1 as const,
			kind: "native-command" as const,
			agentId: "agent-a",
			conversationId: "conversation-a",
			sessionGeneration: 1,
			executionId: "execution-a",
			turnId: "turn-a",
			operationId: "operation-a",
			nativeSessionRef: "native-a",
			capabilityId: "a".repeat(64),
			directoryRevision: "b".repeat(64),
			capabilityName: "compact",
			capabilitySourceVersion: "2.1.246",
			parameters: "",
			parametersDigest: createHash("sha256").update("").digest("hex"),
		} satisfies RuntimeNativeCommandCommandV1;
		expect(driver.createNativeCommandCommand(command)).toEqual(command);
		await expect(
			Promise.resolve().then(() =>
				driver.createNativeCommandCommand({
					...command,
					capabilitySourceVersion: "drifted",
				}),
			),
		).rejects.toMatchObject({ code: "RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED" });
		await expect(
			Promise.resolve().then(() =>
				driver.createNativeCommandCommand({
					...command,
					capabilityName: "workspace-summary",
				}),
			),
		).rejects.toMatchObject({ code: "RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED" });
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("rejects an unknown Claude command before sending a model request", async () => {
	const fixture = await claudeNativeFixture();
	try {
		const first = await fixture.driver.execute(claudeCommand());
		await fixture.settled(first.nativeSessionRef, "execution-one");
		await expect(
			fixture.driver.execute({
				schemaVersion: 1,
				kind: "native-command",
				agentId: "agent-one",
				conversationId: "conversation-one",
				sessionGeneration: 1,
				executionId: "execution-unknown-command",
				turnId: "turn-unknown-command",
				operationId: "execution-unknown-command",
				nativeSessionRef: first.nativeSessionRef,
				capabilityId: "a".repeat(64),
				directoryRevision: "b".repeat(64),
				capabilityName: "unknown-command",
				capabilitySourceVersion: "2.1.246",
				parameters: "",
				parametersDigest: createHash("sha256").update("").digest("hex"),
			}),
		).rejects.toMatchObject({ code: "RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED" });
		expect(fixture.calls).toHaveLength(1);
	} finally {
		await fixture.close();
	}
}, 30000);

it("rejects a credential-free option without Host key delivery", async () => {
	const path = await mkdtemp(join(tmpdir(), "claude-driver-v4-invalid-"));
	try {
		await expect(
			ClaudeRuntimeDriver.open({
				path,
				configVersion: "configuration-v4",
				defaultModelOptionId: "primary",
				defaultReasoningLevel: "high",
				modelOptions: [
					{
						modelOptionId: "primary",
						model: "claude-opus-5",
						reasoningLevels: ["high"],
						authentication: "bearer",
						endpoint: "https://relay.example.test/v1",
					},
				],
			}),
		).rejects.toThrow("RUNTIME_CONFIGURATION_INVALID");
	} finally {
		await rm(path, { recursive: true, force: true });
	}
});

it("runs a native Claude Turn, durably replays its result and resumes the original Session", async () => {
	const path = await mkdtemp(join(tmpdir(), "claude-driver-conformance-"));
	let calls = 0;
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (b) => {
			body += b;
		});
		req.on("end", () => {
			const value = JSON.parse(body);
			expect(value.model).toBe("claude-opus-5");
			expect(value.output_config.effort).toBe("high");
			calls++;
			res.writeHead(200, { "content-type": "text/event-stream" });
			for (const event of [
				{
					type: "message_start",
					message: {
						id: `msg_${calls}`,
						type: "message",
						role: "assistant",
						model: value.model,
						content: [],
						stop_reason: null,
						stop_sequence: null,
						usage: { input_tokens: 10, output_tokens: 0 },
					},
				},
				{
					type: "content_block_start",
					index: 0,
					content_block: { type: "text", text: "" },
				},
				{
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text: `OK-${calls}` },
				},
				{ type: "content_block_stop", index: 0 },
				{
					type: "message_delta",
					delta: { stop_reason: "end_turn", stop_sequence: null },
					usage: { output_tokens: 2 },
				},
				{ type: "message_stop" },
			])
				res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
			res.end();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error();
	const skillDirectory: RuntimeFilesystemSkillDirectoryV1 = {
		generationId: "a".repeat(64),
		findSkills: () => [
			{
				schemaVersion: 1,
				name: "workspace-summary",
				version: "1.0.0",
				packageDigest: "b".repeat(64),
				manifestDigest: "c".repeat(64),
				targetPath: ".agents/skills/workspace-summary",
				readOnly: true,
			},
		],
		readSkill: async () => new Uint8Array([1, 2, 3]),
	};
	const options = {
		path,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				model: "claude-opus-5",
				reasoningLevels: ["high"],
				authentication: "bearer" as const,
				endpoint: `http://127.0.0.1:${address.port}`,
				credential: "synthetic-model-credential",
			},
		],
		skillDirectory,
	};
	let driver = await ClaudeRuntimeDriver.open(options);
	try {
		const command = {
			schemaVersion: 2 as const,
			kind: "submit-turn" as const,
			agentId: "agent-a",
			conversationId: "conversation-a",
			sessionGeneration: 1,
			executionId: "execution-a",
			turnId: "turn-a",
			operationId: "operation-a",
			selection: {
				schemaVersion: 1 as const,
				modelOptionId: "primary",
				reasoningLevel: "high",
			},
			input: { text: "Reply with OK.", attachments: [] },
		};
		const accepted = await driver.execute(command);
		expect(accepted.result).toEqual({ outcome: "accepted", status: "running" });
		await vi.waitFor(
			async () =>
				expect(
					await driver.getStatus(
						accepted.nativeSessionRef,
						command.executionId,
					),
				).toBe("completed"),
			{ timeout: 10000 },
		);
		const persisted = JSON.parse(
			await readFile(
				join(path, accepted.nativeSessionRef, "state.json"),
				"utf8",
			),
		) as {
			turns: {
				operationFacts?: {
					kind: string;
					phase: string;
					model?: Record<string, unknown>;
				}[];
			}[];
		};
		expect(
			persisted.turns[0]?.operationFacts?.map((fact) => fact.phase),
		).toEqual(["intent", "started", "completed"]);
		expect(
			persisted.turns[0]?.operationFacts?.every((fact) => !fact.model?.text),
		).toBe(true);
		const modelEvents = (
			await driver.replayEvents(accepted.nativeSessionRef, command.executionId)
		).filter(
			(event) => event.type === "operation" && event.payload.kind === "model",
		);
		expect(modelEvents.map((event) => event.payload)).toEqual(
			persisted.turns[0]?.operationFacts,
		);

		const commands = await driver.discoverNativeCommands(
			commandRead(accepted.nativeSessionRef),
		);
		expect(commands.map((entry) => entry.name)).toContain("compact");
		expect(
			commands.every((entry) =>
				[
					"clear",
					"compact",
					"context",
					"debug",
					"extra-usage",
					"heapdump",
					"init",
					"loop",
					"schedule",
					"usage",
				].includes(entry.name),
			),
		).toBe(true);
		const commandMetadata = await driver.readNativeMetadataV1(
			"commands",
			metadataRead(accepted.nativeSessionRef),
		);
		if (commandMetadata.selector !== "commands")
			throw new Error("commands unavailable");
		const compact = commandMetadata.capabilities.find(
			(entry) => entry.name === "compact",
		);
		expect(compact).toBeDefined();
		const compactCommand = {
			schemaVersion: 1 as const,
			kind: "native-command" as const,
			agentId: command.agentId,
			conversationId: command.conversationId,
			sessionGeneration: command.sessionGeneration,
			executionId: "execution-compact",
			turnId: "turn-compact",
			operationId: "operation-compact",
			nativeSessionRef: accepted.nativeSessionRef,
			capabilityId: compact?.id ?? "",
			directoryRevision: commandMetadata.revision,
			capabilityName: "compact",
			capabilitySourceVersion: compact?.source.version ?? "",
			parameters: "",
			parametersDigest: createHash("sha256").update("").digest("hex"),
		};
		const compactAccepted = await driver.execute(compactCommand);
		expect(compactAccepted.result).toEqual({
			outcome: "accepted",
			status: "running",
		});
		await vi.waitFor(
			async () =>
				expect(
					await driver.getStatus(
						accepted.nativeSessionRef,
						compactCommand.executionId,
					),
				).toBe("completed"),
			{ timeout: 10000 },
		);
		expect(
			await driver.discoverNativeSkills(commandRead(accepted.nativeSessionRef)),
		).toEqual({
			generationId: skillDirectory.generationId,
			entries: skillDirectory.findSkills(),
		});
		expect(
			await driver.readNativeMetadataV1(
				"commands",
				metadataRead(accepted.nativeSessionRef),
			),
		).toMatchObject({
			selector: "commands",
			capabilities: expect.arrayContaining([
				expect.objectContaining({ name: "compact" }),
			]),
		});
		expect(
			await driver.readNativeMetadataV1(
				"skills",
				metadataRead(accepted.nativeSessionRef),
			),
		).toMatchObject({
			selector: "skills",
			capabilities: [{ name: "workspace-summary" }],
		});
		expect(
			await driver.readNativeSkill(
				commandRead(accepted.nativeSessionRef),
				"workspace-summary",
				"SKILL.md",
			),
		).toEqual(new Uint8Array([1, 2, 3]));
		expect(await driver.getCapabilities()).toMatchObject({
			skills: [
				{
					name: "workspace-summary",
					manifestSha256: "c".repeat(64),
					packageDigest: "b".repeat(64),
				},
			],
		});
		await expect(
			driver.discoverNativeCommands({
				...commandRead(accepted.nativeSessionRef),
				revalidate: async () => {
					throw new Error("revoked");
				},
			}),
		).rejects.toMatchObject({ code: "RUNTIME_GRANT_INVALID" });
		const abort = new AbortController();
		const held = Promise.withResolvers<void>();
		const cancelled = driver.discoverNativeCommands({
			...commandRead(accepted.nativeSessionRef),
			signal: abort.signal,
			revalidate: () => held.promise,
		});
		abort.abort();
		await expect(cancelled).rejects.toMatchObject({
			code: "RUNTIME_GRANT_INVALID",
		});
		const retiringHeld = Promise.withResolvers<void>();
		const retiringRead = driver.discoverNativeCommands({
			...commandRead(accepted.nativeSessionRef),
			revalidate: () => retiringHeld.promise,
		});
		await Promise.resolve();
		const closing = driver.close();
		retiringHeld.resolve();
		await expect(retiringRead).rejects.toMatchObject({
			code: "RUNTIME_GRANT_INVALID",
		});
		await closing;
		expect(
			(
				await driver.replayEvents(
					accepted.nativeSessionRef,
					command.executionId,
				)
			)
				.filter((event) => event.type === "text")
				.map((event) => event.payload.delta)
				.join(""),
		).toBe("OK-1");
		await driver.close();
		driver = await ClaudeRuntimeDriver.open(options);
		expect(await driver.execute(command)).toEqual(accepted);
		expect(
			(
				await driver.replayEvents(
					accepted.nativeSessionRef,
					command.executionId,
				)
			).filter(
				(event) => event.type === "operation" && event.payload.kind === "model",
			),
		).toEqual(modelEvents);

		const next = {
			...command,
			operationId: "operation-b",
			executionId: "execution-b",
			turnId: "turn-b",
			nativeSessionRef: accepted.nativeSessionRef,
		};
		const resumed = await driver.execute(next);
		expect(resumed.nativeSessionRef).toBe(accepted.nativeSessionRef);
		await vi.waitFor(
			async () =>
				expect(
					await driver.getStatus(resumed.nativeSessionRef, next.executionId),
				).toBe("completed"),
			{ timeout: 10000 },
		);
		expect(calls).toBe(2);
		await driver.close();
		await rm(join(path, accepted.nativeSessionRef, "state.json"));
		driver = await ClaudeRuntimeDriver.open(options);
		await expect(
			driver.getStatus(accepted.nativeSessionRef, command.executionId),
		).rejects.toThrow("Runtime session could not be recovered");
		await expect(
			driver.execute({
				...next,
				operationId: "operation-c",
				executionId: "execution-c",
				turnId: "turn-c",
			}),
		).rejects.toThrow("Runtime session could not be recovered");
		expect(calls).toBe(2);
	} finally {
		await driver.close();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await rm(path, { recursive: true, force: true });
	}
}, 30000);

it("keeps two Claude Session workspace and memory roots disjoint", async () => {
	const path = await mkdtemp(join(tmpdir(), "claude-driver-isolation-"));
	let calls = 0;
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			const value = JSON.parse(body);
			calls++;
			res.writeHead(200, { "content-type": "text/event-stream" });
			for (const event of [
				{
					type: "message_start",
					message: {
						id: `msg_isolation_${calls}`,
						type: "message",
						role: "assistant",
						model: value.model,
						content: [],
						stop_reason: null,
						stop_sequence: null,
						usage: { input_tokens: 1, output_tokens: 0 },
					},
				},
				{
					type: "content_block_start",
					index: 0,
					content_block: { type: "text", text: "" },
				},
				{
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text: "OK" },
				},
				{ type: "content_block_stop", index: 0 },
				{
					type: "message_delta",
					delta: { stop_reason: "end_turn", stop_sequence: null },
					usage: { output_tokens: 1 },
				},
				{ type: "message_stop" },
			])
				res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
			res.end();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error();
	const driver = await ClaudeRuntimeDriver.open({
		path,
		configVersion: "configuration-isolation",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				model: "claude-opus-5",
				reasoningLevels: ["high"],
				authentication: "bearer" as const,
				endpoint: `http://127.0.0.1:${address.port}`,
				credential: "synthetic-model-credential",
			},
		],
	});
	const command = (suffix: string) => ({
		schemaVersion: 2 as const,
		kind: "submit-turn" as const,
		agentId: "agent-a",
		conversationId: `conversation-${suffix}`,
		sessionGeneration: 1,
		executionId: `execution-${suffix}`,
		turnId: `turn-${suffix}`,
		operationId: `operation-${suffix}`,
		selection: {
			schemaVersion: 1 as const,
			modelOptionId: "primary",
			reasoningLevel: "high" as const,
		},
		input: { text: "Reply without private content.", attachments: [] },
	});
	try {
		const first = await driver.execute(command("first"));
		const second = await driver.execute(command("second"));
		await vi.waitFor(
			async () =>
				expect(
					await driver.getStatus(first.nativeSessionRef, "execution-first"),
				).toBe("completed"),
			{ timeout: 10000 },
		);
		await vi.waitFor(
			async () =>
				expect(
					await driver.getStatus(second.nativeSessionRef, "execution-second"),
				).toBe("completed"),
			{ timeout: 10000 },
		);
		expect(first.nativeSessionRef).not.toBe(second.nativeSessionRef);
		const canonicalPath = await realpath(path);
		const firstRoot = join(canonicalPath, first.nativeSessionRef);
		const secondRoot = join(canonicalPath, second.nativeSessionRef);
		expect(await realpath(join(firstRoot, "workspace"))).toBe(
			join(firstRoot, "workspace"),
		);
		expect(await realpath(join(secondRoot, "workspace"))).toBe(
			join(secondRoot, "workspace"),
		);
		expect(await realpath(join(firstRoot, "memory"))).toBe(
			join(firstRoot, "memory"),
		);
		expect(await realpath(join(secondRoot, "memory"))).toBe(
			join(secondRoot, "memory"),
		);
		await writeFile(join(firstRoot, "workspace", "first.txt"), "first");
		await writeFile(join(firstRoot, "memory", "MEMORY.md"), "first-memory");
		await writeFile(join(secondRoot, "workspace", "second.txt"), "second");
		await writeFile(join(secondRoot, "memory", "MEMORY.md"), "second-memory");
		await expect(
			access(join(secondRoot, "workspace", "first.txt")),
		).rejects.toThrow();
		await expect(
			access(join(firstRoot, "workspace", "second.txt")),
		).rejects.toThrow();
		expect(calls).toBe(2);
	} finally {
		await driver.close();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await rm(path, { recursive: true, force: true });
	}
}, 30000);

// #3225：附件物化到会话 Sandbox 工作区并附清单，图片另外作为 SDK image 块。
const claudeAttachmentFixtures: Record<
	string,
	{ name: string; mediaType: string; bytes: Buffer }
> = {
	"file-pdf": {
		name: "report.pdf",
		mediaType: "application/pdf",
		bytes: Buffer.from("%PDF-1.4\n%claude-attachment-pdf\n"),
	},
	"file-csv": {
		name: "table.csv",
		mediaType: "text/csv",
		bytes: Buffer.from("name,value\nclaude-attachment-csv,1\n"),
	},
	"file-txt": {
		name: "notes.txt",
		mediaType: "text/plain",
		bytes: Buffer.from("claude-attachment-text\n"),
	},
	"file-png": {
		name: "image.png",
		mediaType: "image/png",
		bytes: Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
			"base64",
		),
	},
};

function claudeAttachmentBridge(
	reads: string[] = [],
	fixtures = claudeAttachmentFixtures,
): RuntimeFileBridgePortV1 {
	return {
		readInput: async (fileId) => {
			reads.push(fileId);
			const fixture = fixtures[fileId];
			if (!fixture) throw new Error("RUNTIME_FILE_INPUT_NOT_AUTHORIZED");
			return {
				fileId,
				descriptor: {
					name: fixture.name,
					mediaType: fixture.mediaType,
					sizeBytes: fixture.bytes.byteLength,
					sha256: createHash("sha256").update(fixture.bytes).digest("hex"),
				},
				body: new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new Uint8Array(fixture.bytes));
						controller.close();
					},
				}),
			};
		},
		writeResult: async () => {
			throw new Error("unused");
		},
		revalidate: () => {},
	};
}

const claudeAttachmentRef = (fileId: string) =>
	createHash("sha256").update(fileId).digest("hex").slice(0, 16);

it("materializes PDF, CSV, TXT and PNG into the Claude workspace with a manifest and an SDK image block (#3225)", async () => {
	const f = await claudeNativeFixture();
	try {
		const fileIds = ["file-pdf", "file-csv", "file-txt", "file-png"];
		const command = {
			...claudeCommand("files"),
			input: { text: "inspect", attachments: fileIds },
		};
		const accepted = await f.driver.execute(command, {
			fileBridge: claudeAttachmentBridge(),
		});
		expect(accepted.result).toEqual({ outcome: "accepted", status: "running" });
		await f.settled(accepted.nativeSessionRef, command.executionId);
		const body = JSON.stringify(f.calls[0]?.body);
		const workspace = join(f.path, accepted.nativeSessionRef, "workspace");
		for (const fileId of fileIds) {
			const fixture = claudeAttachmentFixtures[fileId];
			if (!fixture) throw new Error();
			const relative = `.agent-infra/attachments/${claudeAttachmentRef(fileId)}/${fixture.name}`;
			// 工作区内的副本与上传对象的 SHA-256 一致。
			expect(
				createHash("sha256")
					.update(await readFile(join(workspace, relative)))
					.digest("hex"),
			).toBe(createHash("sha256").update(fixture.bytes).digest("hex"));
			// 原生输入里的清单列出名称、媒体类型、字节数和工作区相对路径。
			expect(body).toContain(
				`media type: ${fixture.mediaType}, size: ${fixture.bytes.byteLength} bytes, path: \\"${relative}\\"`,
			);
		}
		expect(body).toContain("inspect\\n\\nAttachments (saved in your workspace");
		const png = claudeAttachmentFixtures["file-png"]?.bytes ?? Buffer.alloc(0);
		// 图片同时作为 SDK image 块交给模型；其他类型只在工作区与清单中。
		expect(body).toContain(png.toString("base64"));
		expect(body).toContain('"media_type":"image/png"');
		expect(body).not.toContain("claude-attachment-csv");
		expect(body).not.toContain('"media_type":"application/pdf"');
		expect(await f.driver.getCapabilities()).toMatchObject({
			attachments: true,
		});
		// Driver 状态与事件不含工作区路径、附件内容。
		const persisted = [
			await readFile(join(f.path, "index.json"), "utf8"),
			await readFile(
				join(f.path, accepted.nativeSessionRef, "state.json"),
				"utf8",
			),
			JSON.stringify(
				await f.driver.replayEvents(
					accepted.nativeSessionRef,
					command.executionId,
				),
			),
		].join("\n");
		for (const forbidden of [
			workspace,
			".agent-infra/attachments",
			"claude-attachment-text",
			png.toString("base64"),
		])
			expect(persisted).not.toContain(forbidden);
	} finally {
		await f.close();
	}
}, 30000);

it("submits an attachment-only Claude message as the manifest plus native image and restores the copy on the next execution (#3225)", async () => {
	const f = await claudeNativeFixture();
	try {
		const command = {
			...claudeCommand("only"),
			input: { attachments: ["file-png", "file-txt"] },
		};
		const accepted = await f.driver.execute(command, {
			fileBridge: claudeAttachmentBridge(),
		});
		expect(accepted.result).toEqual({ outcome: "accepted", status: "running" });
		await f.settled(accepted.nativeSessionRef, command.executionId);
		const body = JSON.stringify(f.calls[0]?.body);
		expect(body).toContain(
			'"text":"Attachments (saved in your workspace; paths are relative to your workspace root):',
		);
		expect(body).toContain(
			claudeAttachmentFixtures["file-png"]?.bytes.toString("base64"),
		);
		// 重新生成：同一附件复用同一路径；被改写的副本恢复为原内容。
		const target = join(
			f.path,
			accepted.nativeSessionRef,
			"workspace",
			".agent-infra/attachments",
			claudeAttachmentRef("file-txt"),
			"notes.txt",
		);
		await chmod(target, 0o600);
		await writeFile(target, "tampered");
		const regenerated = await f.driver.execute(
			{ ...claudeCommand("again"), input: command.input },
			{ fileBridge: claudeAttachmentBridge() },
		);
		expect(regenerated.result).toMatchObject({ outcome: "accepted" });
		expect(regenerated.nativeSessionRef).toBe(accepted.nativeSessionRef);
		expect(await readFile(target)).toEqual(
			claudeAttachmentFixtures["file-txt"]?.bytes,
		);
		await f.settled(accepted.nativeSessionRef, "execution-again");
		expect(JSON.stringify(f.calls.at(-1)?.body)).toContain(
			`.agent-infra/attachments/${claudeAttachmentRef("file-txt")}/notes.txt`,
		);
	} finally {
		await f.close();
	}
}, 30000);

it("declares a platform refusal of an attachment before the native query and keeps the Conversation usable (#3314)", async () => {
	const f = await claudeNativeFixture();
	try {
		const refused = {
			...claudeCommand("refused"),
			input: { text: "inspect", attachments: ["file-png"] },
		};
		await expect(
			f.driver.execute(refused, {
				fileBridge: {
					...claudeAttachmentBridge(),
					readInput: async () => {
						throw new RuntimeFileInputRejectedError();
					},
				},
			}),
		).rejects.toMatchObject({
			code: "RUNTIME_FILE_INPUT_REJECTED",
			retryable: false,
			driverFailureKind: "file_input_rejected",
		});
		// 物化发生在 retire、原生 query 与本操作的持久记录之前。
		expect(f.calls).toHaveLength(0);
		expect(await f.driver.lookupOperation(refused)).toEqual({
			state: "missing",
		});

		// #3373：不是明确拒绝的读取失败发生在本操作记录与原生 query 之前，声明未提交。
		const uncertainCommand = {
			...claudeCommand("uncertain"),
			input: { text: "inspect", attachments: ["file-png"] },
		};
		const uncertain = await f.driver
			.execute(uncertainCommand, {
				fileBridge: {
					...claudeAttachmentBridge(),
					readInput: async () => {
						throw new Error("RUNTIME_FILE_EXCHANGE_UNAVAILABLE");
					},
				},
			})
			.catch((error: unknown) => error);
		expect(uncertain).toMatchObject({
			code: "RUNTIME_TURN_NOT_SUBMITTED",
			retryable: true,
			driverFailureKind: "not_submitted",
			reason: "file_input_unavailable",
		});
		expect(await f.driver.lookupOperation(uncertainCommand)).toEqual({
			state: "missing",
		});

		// 被拒绝的执行不占用该 Conversation：下一条消息正常受理。
		const next = {
			...claudeCommand("next"),
			input: { text: "inspect", attachments: ["file-png"] },
		};
		const accepted = await f.driver.execute(next, {
			fileBridge: claudeAttachmentBridge(),
		});
		expect(accepted.result).toEqual({ outcome: "accepted", status: "running" });
		await f.settled(accepted.nativeSessionRef, next.executionId);
		expect(f.calls).toHaveLength(1);
	} finally {
		await f.close();
	}
}, 30000);

it("rejects Claude attachments beyond the Driver bounds, a planted link or a foreign fileId before native submission (#3225)", async () => {
	const path = await mkdtemp(join(tmpdir(), "claude-driver-files-bounds-"));
	const driver = await openAttachmentDriver(path);
	try {
		const reads: string[] = [];
		// 单条消息超过 32 个：在任何读取之前拒绝。
		await expect(
			driver.execute(
				{
					...attachmentCommand,
					input: {
						text: "inspect",
						attachments: Array.from({ length: 33 }, (_, i) => `file-${i}`),
					},
				},
				{ fileBridge: claudeAttachmentBridge(reads) },
			),
		).rejects.toMatchObject({ code: "RUNTIME_NATIVE_SESSION_UNAVAILABLE" });
		expect(reads).toEqual([]);
		// 单文件超过 50 MiB：不传输、不落盘。
		await expect(
			driver.execute(attachmentCommand, {
				fileBridge: attachmentBridge(
					{
						mediaType: "application/pdf",
						sizeBytes: 50 * 1024 * 1024 + 1,
						sha256: "a".repeat(64),
					},
					new Uint8Array(1),
				),
			}),
		).rejects.toMatchObject({
			code: "RUNTIME_TURN_NOT_SUBMITTED",
			reason: "file_input_unavailable",
		});
		// 不在本次 Grant 中的 fileId（跨会话、跨执行）读不到。
		await expect(
			driver.execute(
				{
					...attachmentCommand,
					input: { text: "inspect", attachments: ["file-foreign"] },
				},
				{ fileBridge: claudeAttachmentBridge() },
			),
		).rejects.toMatchObject({
			code: "RUNTIME_TURN_NOT_SUBMITTED",
			cause: expect.objectContaining({
				message: "RUNTIME_FILE_INPUT_NOT_AUTHORIZED",
			}),
		});
		const [ref] = await readdir(path).then((entries) =>
			entries.filter((entry) => entry !== "index.json"),
		);
		if (!ref) throw new Error("missing session directory");
		const workspace = join(path, ref, "workspace");
		const outside = join(path, "outside");
		await mkdir(outside, { mode: 0o700 });
		await mkdir(workspace, { recursive: true, mode: 0o700 });
		await rm(join(workspace, ".agent-infra"), { recursive: true, force: true });
		await symlink(outside, join(workspace, ".agent-infra"));
		// 平台目录中预先放置的符号链接导致拒绝，平台目录之外不受影响。
		await expect(
			driver.execute(
				{
					...attachmentCommand,
					input: { text: "inspect", attachments: ["file-txt"] },
				},
				{ fileBridge: claudeAttachmentBridge() },
			),
		).rejects.toMatchObject({
			code: "RUNTIME_TURN_NOT_SUBMITTED",
			reason: "file_input_unavailable",
		});
		expect(await readdir(outside)).toEqual([]);
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("rejects an attachment whose bytes do not match the admitted digest", async () => {
	const path = await mkdtemp(join(tmpdir(), "claude-driver-files-digest-"));
	const driver = await openAttachmentDriver(path);
	const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
	try {
		await expect(
			driver.execute(attachmentCommand, {
				fileBridge: attachmentBridge(
					{
						mediaType: "image/png",
						sizeBytes: bytes.byteLength,
						sha256: "a".repeat(64),
					},
					bytes,
				),
			}),
		).rejects.toMatchObject({
			code: "RUNTIME_TURN_NOT_SUBMITTED",
			reason: "file_input_unavailable",
		});
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("refuses native submission when the file authority lapses after materialization", async () => {
	const path = await mkdtemp(join(tmpdir(), "claude-driver-files-authority-"));
	const driver = await openAttachmentDriver(path);
	const bytes = new TextEncoder().encode("claude-lapsed-authority-probe-image");
	let revalidations = 0;
	try {
		const bridge = attachmentBridge(
			{
				mediaType: "image/png",
				sizeBytes: bytes.byteLength,
				sha256: createHash("sha256").update(bytes).digest("hex"),
			},
			bytes,
			() => {
				revalidations += 1;
				// The authority lapses after materialization but before the native request.
				if (revalidations === 2) {
					throw new Error("RUNTIME_FILE_BRIDGE_CONTEXT_STALE");
				}
			},
		);
		await expect(
			driver.execute(attachmentCommand, { fileBridge: bridge }),
		).rejects.toMatchObject({
			code: "RUNTIME_TURN_NOT_SUBMITTED",
			driverFailureKind: "not_submitted",
			reason: "session_preparation_failed",
			cause: expect.objectContaining({
				message: "RUNTIME_FILE_BRIDGE_CONTEXT_STALE",
			}),
		});
		// The last check runs at the native submission boundary.
		expect(revalidations).toBe(2);
		// #3373：本操作的记录与 Turn 已回滚，Host 可以记为未提交；以新 Grant 重提即被受理，
		// 不会因残留的 unknown Turn 被判为繁忙。
		expect(await driver.lookupOperation(attachmentCommand)).toEqual({
			state: "missing",
		});
		const resubmitted = await driver.execute(attachmentCommand, {
			fileBridge: bridge,
		});
		expect(resubmitted.result).toEqual({
			outcome: "accepted",
			status: "running",
		});
	} finally {
		await driver.close();
		await rm(path, { recursive: true, force: true });
	}
});

it("rechecks the original FileBridge after native Skill registration before sending the attachment", async () => {
	const f = await claudeNativeFixture();
	const view = await realpath(
		await mkdtemp(join(tmpdir(), "claude-catalog-file-")),
	);
	try {
		const folder = join(view, ".agents", "skills", "weekly-report");
		await mkdir(folder, { recursive: true });
		await writeFile(join(view, ".agents", "sha256"), "a".repeat(64));
		await writeFile(
			join(folder, "SKILL.md"),
			"---\nname: weekly-report\ndescription: Weekly reports\n---\nWeekly format\n",
		);
		await f.restart({
			...f.options,
			deploymentInstructions: {
				scope: "agent-one:conversation-one",
				root: view,
			},
			authorizeToolAction: async () => ({ revalidate: () => {} }),
		});
		const revalidate = vi
			.fn<() => void>()
			.mockImplementationOnce(() => {})
			.mockImplementationOnce(() => {})
			.mockImplementationOnce(() => {
				throw new Error("FILE_GRANT_EXPIRED");
			});
		const bridge = { ...claudeAttachmentBridge(), revalidate };
		const command = {
			...claudeCommand("catalog-file"),
			input: { text: "Inspect this attachment", attachments: ["file-png"] },
		};
		await expect(
			f.driver.execute(command, { fileBridge: bridge }),
		).rejects.toMatchObject({
			code: "RUNTIME_TURN_NOT_SUBMITTED",
			reason: "session_preparation_failed",
			cause: expect.objectContaining({ message: "FILE_GRANT_EXPIRED" }),
		});
		expect(await f.driver.lookupOperation(command)).toEqual({
			state: "missing",
		});
		expect(f.calls).toHaveLength(0);
		const retry = await f.driver.execute(command, {
			fileBridge: claudeAttachmentBridge(),
		});
		expect(retry.result.outcome).toBe("accepted");
		await f.settled(retry.nativeSessionRef, command.executionId);
		expect(f.calls).toHaveLength(1);
	} finally {
		await f.close();
		await rm(view, { recursive: true, force: true });
	}
});

it("delivers a per-execution key for a credential-free Claude option", async () => {
	const path = await mkdtemp(join(tmpdir(), "claude-driver-v4-"));
	const keys = new Map([
		["execution-a", "execution-key-a-0123456789"],
		["execution-b", "execution-key-b-0123456789"],
	]);
	const actions: RuntimeExternalActionAuthorization[] = [];
	const authorizationHeaders: string[] = [];
	let activeExecution = "";
	let calls = 0;
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			const value = JSON.parse(body);
			expect(value.model).toBe("claude-opus-5");
			authorizationHeaders.push(req.headers.authorization ?? "");
			calls++;
			res.writeHead(200, { "content-type": "text/event-stream" });
			for (const event of [
				{
					type: "message_start",
					message: {
						id: `msg_${calls}`,
						type: "message",
						role: "assistant",
						model: value.model,
						content: [],
						stop_reason: null,
						stop_sequence: null,
						usage: { input_tokens: 10, output_tokens: 0 },
					},
				},
				{
					type: "content_block_start",
					index: 0,
					content_block: { type: "text", text: "" },
				},
				{
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text: `OK-${calls}` },
				},
				{ type: "content_block_stop", index: 0 },
				{
					type: "message_delta",
					delta: { stop_reason: "end_turn", stop_sequence: null },
					usage: { output_tokens: 2 },
				},
				{ type: "message_stop" },
			])
				res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
			res.end();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error();
	let driver: Awaited<ReturnType<typeof ClaudeRuntimeDriver.open>>;
	driver = await ClaudeRuntimeDriver.open({
		path,
		configVersion: "configuration-v4",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				model: "claude-opus-5",
				reasoningLevels: ["high"],
				authentication: "bearer",
				endpoint: `http://127.0.0.1:${address.port}`,
			},
		],
		authorizeModelAction: async (action) => {
			await driver.validateExternalAction(action);
			activeExecution = action.executionId;
			actions.push(action);
			return { relayKey: keys.get(action.executionId) };
		},
	});
	try {
		const command = {
			schemaVersion: 2 as const,
			kind: "submit-turn" as const,
			agentId: "agent-a",
			conversationId: "conversation-a",
			sessionGeneration: 1,
			executionId: "execution-a",
			turnId: "turn-a",
			operationId: "operation-a",
			selection: {
				schemaVersion: 1 as const,
				modelOptionId: "primary",
				reasoningLevel: "high",
			},
			input: { text: "Reply with OK.", attachments: [] },
		};
		const first = await driver.execute(command);
		await vi.waitFor(
			async () =>
				expect(
					await driver.getStatus(first.nativeSessionRef, command.executionId),
				).toBe("completed"),
			{ timeout: 10000 },
		);
		expect(activeExecution).toBe("execution-a");
		expect(authorizationHeaders.length).toBeGreaterThan(0);
		expect(new Set(authorizationHeaders)).toEqual(
			new Set([`Bearer ${keys.get("execution-a")}`]),
		);
		expect(actions).toHaveLength(authorizationHeaders.length);
		for (const action of actions) {
			expect(action.kind).toBe("model");
			expect(action.nativeSessionRef).toBe(first.nativeSessionRef);
			expect(action.executionId).toBe("execution-a");
			expect(action.runtimeOperationId).toBe("execution-a");
			await expect(driver.validateExternalAction(action)).rejects.toMatchObject(
				{ code: "RUNTIME_GRANT_INVALID" },
			);
		}

		const previousHeaders = authorizationHeaders.length;
		const next = {
			...command,
			operationId: "operation-b",
			executionId: "execution-b",
			turnId: "turn-b",
			nativeSessionRef: first.nativeSessionRef,
		};
		const second = await driver.execute(next);
		await vi.waitFor(
			async () =>
				expect(
					await driver.getStatus(second.nativeSessionRef, next.executionId),
				).toBe("completed"),
			{ timeout: 10000 },
		);
		expect(authorizationHeaders.slice(previousHeaders).length).toBeGreaterThan(
			0,
		);
		expect(new Set(authorizationHeaders.slice(previousHeaders))).toEqual(
			new Set([`Bearer ${keys.get("execution-b")}`]),
		);
		expect(
			actions
				.slice(previousHeaders)
				.every((action) => action.executionId === "execution-b"),
		).toBe(true);
		for (const action of actions.slice(previousHeaders))
			await expect(driver.validateExternalAction(action)).rejects.toMatchObject(
				{ code: "RUNTIME_GRANT_INVALID" },
			);
	} finally {
		await driver.close();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await rm(path, { recursive: true, force: true });
	}
}, 30000);

it("declares an unsubmitted Turn when the Connection tools cannot be set up for Claude", async () => {
	const f = await claudeNativeFixture();
	try {
		await f.restart({
			...f.options,
			dynamicConnectionClient: {
				declared: {
					contract: { ref: "connection", revision: "r1" },
					tools: [
						{
							name: "unsupported_tool",
							description:
								"uses a keyword the Claude conversion does not support",
							inputSchema: {
								type: "object",
								properties: { value: { $ref: "#/$defs/value" } },
							},
						},
					],
				},
				resolveTarget: async () => {
					throw new DynamicConnectionRefusalV1("authorization_required");
				},
				resolveInput: async () => {
					throw new DynamicConnectionRefusalV1("authorization_required");
				},
			},
		});
		const command = claudeCommand("connection-setup");
		const failure = await f.driver
			.execute(command)
			.catch((error: unknown) => error);
		// The failure happens before the native request: the Turn is rolled back and
		// declared unsubmitted with a fixed code, not left as an unknown acceptance.
		expect(failure).toMatchObject({
			code: "RUNTIME_TURN_NOT_SUBMITTED",
			retryable: true,
			driverFailureKind: "not_submitted",
			reason: "session_preparation_failed",
		});
		expect(f.calls).toHaveLength(0);
		expect(await f.driver.lookupOperation(command)).toEqual({
			state: "missing",
		});
	} finally {
		await f.close();
	}
});
