import {
	chmod,
	link,
	mkdir,
	mkdtemp,
	realpath,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import {
	claudeNativeSkillCatalogV1,
	claudeNativeSkillLaunchOptions,
	readClaudeNativeSkillFileV1,
} from "./claude-runtime-driver.js";
import { piNativeSkillArguments } from "./pi-bootstrap.js";
import { PiRuntimeDriver } from "./pi-runtime-driver.js";
import {
	createAppliedRuntimeSkillDirectoryV1,
	createFilesystemRuntimeSkillDirectoryV1,
	RuntimeSkillDirectoryErrorV1,
} from "./skill-hub-directory.js";

const content = "# Workspace summary\n";
const digest = "a".repeat(64);
const projection = {
	schemaVersion: 1 as const,
	agentId: "agent-a",
	agentVersion: "version-a",
	skillVersion: {
		schemaVersion: 1 as const,
		skillId: "skill-a",
		skillVersionId: "skill-version-a",
		provider: "skillhub" as const,
		version: "1.0.0",
		packageObjectVersion: "object-a",
		packageDigest: digest,
		manifestDigest: "b".repeat(64),
		signatureDigest: "c".repeat(64),
	},
	manifest: {
		schemaVersion: 1 as const,
		name: "workspace-summary",
		version: "1.0.0",
		entryPath: "SKILL.md" as const,
		files: [
			{ path: "SKILL.md", sizeBytes: Buffer.byteLength(content), sha256: "" },
		],
		packageDigest: digest,
	},
	targetPath: ".agents/skills/workspace-summary",
	readOnly: true as const,
	grant: {
		schemaVersion: 1 as const,
		tools: [],
		connections: [],
		fileRoots: [],
		networkOrigins: [],
		scripts: false as const,
	},
};

function expectNativeRejected(
	directory: ReturnType<typeof createFilesystemRuntimeSkillDirectoryV1>,
) {
	expect(() => directory.nativeSkillPaths?.()).toThrow(
		RuntimeSkillDirectoryErrorV1,
	);
	expect(() => claudeNativeSkillLaunchOptions(directory)).toThrow(
		RuntimeSkillDirectoryErrorV1,
	);
	expect(() => piNativeSkillArguments(directory)).toThrow(
		RuntimeSkillDirectoryErrorV1,
	);
}

const reference = "fixed reference marker\n";

async function fixture(withReference = false) {
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "runtime-skill-root-")),
	);
	const skillRoot = join(root, ".agents", "skills", "workspace-summary");
	await mkdir(skillRoot, { recursive: true });
	await writeFile(join(skillRoot, "SKILL.md"), content, { mode: 0o444 });
	const fileDigest = await import("node:crypto").then(({ createHash }) =>
		createHash("sha256").update(content).digest("hex"),
	);
	const input = structuredClone(projection);
	const file = input.manifest.files[0];
	if (!file) throw new Error("Missing fixture file");
	file.sha256 = fileDigest;
	if (withReference) {
		const path = join(skillRoot, "references");
		await mkdir(path);
		await writeFile(join(path, "expected.txt"), reference, { mode: 0o444 });
		const { createHash } = await import("node:crypto");
		input.manifest.files.push({
			path: "references/expected.txt",
			sizeBytes: Buffer.byteLength(reference),
			sha256: createHash("sha256").update(reference).digest("hex"),
		});
		await chmod(path, 0o555);
	}
	await chmod(root, 0o555);
	await chmod(join(root, ".agents"), 0o555);
	await chmod(join(root, ".agents", "skills"), 0o555);
	await chmod(skillRoot, 0o555);
	return { root, input };
}

async function removeFixture(root: string) {
	await chmod(
		join(root, ".agents/skills/workspace-summary/references"),
		0o755,
	).catch(() => {});
	await chmod(
		join(root, ".agents", "skills", "workspace-summary"),
		0o755,
	).catch(() => {});
	await chmod(join(root, ".agents", "skills"), 0o755).catch(() => {});
	await chmod(join(root, ".agents"), 0o755).catch(() => {});
	await chmod(root, 0o755).catch(() => {});
	await rm(root, { recursive: true, force: true });
}

it("lists the Applied Skill for default Pi and refuses a changed mount", async () => {
	const f = await fixture(true);
	const state = await mkdtemp(join(tmpdir(), "pi-applied-metadata-"));
	const generationId = "e".repeat(64);
	const configurationRevision = 4;
	const syncRevision = 2;
	const { agentId, agentVersion, skillVersion, grant, targetPath } = f.input;
	const binding = {
		schemaVersion: 1 as const,
		agentId,
		agentVersion,
		skillName: f.input.manifest.name,
		configurationRevision,
		syncRevision,
	};
	const skillDirectory = createAppliedRuntimeSkillDirectoryV1({
		root: f.root,
		agentId,
		agentVersion,
		configurationRevision,
		generationId,
		projections: [f.input],
		appliedBindings: [
			{
				...binding,
				skillVersion,
				grant,
				state: "synced",
				failureReason: null,
				appliedReceipt: {
					...binding,
					skillVersionId: skillVersion.skillVersionId,
					packageDigest: skillVersion.packageDigest,
					manifestDigest: skillVersion.manifestDigest,
					generationId,
					targetPath,
					readOnly: true,
				},
			},
		],
	});
	const driver = await PiRuntimeDriver.open({
		path: state,
		configVersion: "configuration-a",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				nativeModelId: "configured/model",
				reasoningLevels: ["high"],
			},
		],
		skillDirectory,
		launch: async () => ({
			command: process.execPath,
			args: [
				fileURLToPath(new URL("./pi-peer.test-support.mjs", import.meta.url)),
			],
			env: {},
		}),
	});
	const scope = {
		agentId,
		conversationId: "conversation-a",
		executionId: "execution-a",
		sessionGeneration: 1,
	};
	const selection = {
		schemaVersion: 1 as const,
		modelOptionId: "primary",
		reasoningLevel: "high",
	};
	try {
		const accepted = await driver.execute({
			schemaVersion: 2,
			kind: "submit-turn",
			...scope,
			turnId: "turn-a",
			operationId: "operation-a",
			input: { text: "synthetic input", attachments: [] },
			selection,
		});
		const authority = {
			principal: { kind: "user" as const, id: "reader" },
			scope,
		};
		const read = {
			nativeSessionRef: accepted.nativeSessionRef,
			signal: new AbortController().signal,
			expiresAt: Date.now() + 10_000,
			assertCurrent: () => authority,
			revalidate: async () => authority,
		};
		await expect(
			driver.readNativeMetadataV1("skills", read),
		).resolves.toMatchObject({
			selector: "skills",
			capabilities: [
				{ name: "workspace-summary", source: { version: "1.0.0" } },
			],
		});
		await expect(
			driver.readNativeSkill(
				{ ...read, revalidate: async () => {} },
				"workspace-summary",
				"references/expected.txt",
			),
		).resolves.toEqual(new TextEncoder().encode(reference));
		const entry = join(f.root, targetPath, "SKILL.md");
		await chmod(entry, 0o644);
		await writeFile(entry, content.toLowerCase());
		await chmod(entry, 0o444);
		await expect(
			driver.readNativeMetadataV1("skills", read),
		).rejects.toMatchObject({
			code: "RUNTIME_SKILL_DIRECTORY_UNAVAILABLE",
		});
	} finally {
		await driver.close();
		await rm(state, { recursive: true, force: true });
		await removeFixture(f.root);
	}
});

it.each(["SKILL.md", "references/expected.txt"])(
	"reads canonical mounted Skill path through Claude bridge: %s",
	async (resourcePath) => {
		const f = await fixture(true);
		try {
			const directory = createFilesystemRuntimeSkillDirectoryV1({
				root: f.root,
				agentId: "agent-a",
				agentVersion: "version-a",
				generationId: "e".repeat(64),
				projections: [f.input],
			});
			await expect(
				readClaudeNativeSkillFileV1(
					directory,
					join(f.root, f.input.targetPath, resourcePath),
				),
			).resolves.toEqual(
				new TextEncoder().encode(
					resourcePath === "SKILL.md" ? content : reference,
				),
			);
		} finally {
			await removeFixture(f.root);
		}
	},
);

it("gives Claude only bounded fixed-version metadata before an explicit Skill read", async () => {
	const f = await fixture(true);
	try {
		const directory = createFilesystemRuntimeSkillDirectoryV1({
			root: f.root,
			agentId: "agent-a",
			agentVersion: "version-a",
			generationId: "e".repeat(64),
			projections: [f.input],
		});
		const read = vi.spyOn(directory, "readSkill");
		const metadata = claudeNativeSkillCatalogV1(directory);
		expect(metadata).toContain('"name":"workspace-summary"');
		expect(metadata).toContain('"version":"1.0.0"');
		expect(metadata).toContain(join(f.root, f.input.targetPath, "SKILL.md"));
		expect(metadata).not.toContain(content);
		expect(metadata).not.toContain(reference);
		expect(read).not.toHaveBeenCalled();
		const entry = directory.findSkills()[0];
		if (!entry) throw new Error("Missing fixture Skill");
		expect(() =>
			claudeNativeSkillCatalogV1({
				...directory,
				findSkills: () => [{ ...entry, version: "v".repeat(30_001) }],
			}),
		).toThrow(RuntimeSkillDirectoryErrorV1);
	} finally {
		await removeFixture(f.root);
	}
});

it("keeps unknown and unlisted Claude Skill paths unavailable", async () => {
	const f = await fixture(true);
	try {
		const directory = createFilesystemRuntimeSkillDirectoryV1({
			root: f.root,
			agentId: "agent-a",
			agentVersion: "version-a",
			generationId: "e".repeat(64),
			projections: [f.input],
		});
		for (const path of [
			join(f.root, ".agents/skills/unknown/SKILL.md"),
			join(f.root, f.input.targetPath, "references/missing.txt"),
		])
			await expect(
				readClaudeNativeSkillFileV1(directory, path),
			).rejects.toThrow(RuntimeSkillDirectoryErrorV1);
		for (const path of [
			join(f.root, ".agents/SKILLS.md"),
			join(`${f.root}-other`, f.input.targetPath, "SKILL.md"),
		])
			await expect(
				readClaudeNativeSkillFileV1(directory, path),
			).resolves.toBeUndefined();
	} finally {
		await removeFixture(f.root);
	}
});

it("reads byte-identical verified Skill files from the mounted generation", async () => {
	const f = await fixture();
	try {
		const directory = createFilesystemRuntimeSkillDirectoryV1({
			root: f.root,
			agentId: "agent-a",
			agentVersion: "version-a",
			generationId: "e".repeat(64),
			projections: [f.input],
		});
		expect(directory.findSkills()).toHaveLength(1);
		expect(directory.nativeSkillPaths?.()).toEqual([
			join(f.root, ".agents/skills/workspace-summary/SKILL.md"),
		]);
		expect(claudeNativeSkillLaunchOptions(directory)).toEqual({
			additionalDirectories: [f.root],
			skills: ["workspace-summary"],
		});
		expect(piNativeSkillArguments(directory)).toEqual([
			"--no-skills",
			"--skill",
			join(f.root, ".agents/skills/workspace-summary/SKILL.md"),
		]);
		await expect(
			directory.readSkill("workspace-summary", "SKILL.md"),
		).resolves.toEqual(new TextEncoder().encode(content));
	} finally {
		await removeFixture(f.root);
	}
});

it.each(["../SKILL.md", "/SKILL.md", "missing.txt"])(
	"rejects unsafe or unlisted path %s",
	async (relativePath) => {
		const f = await fixture();
		try {
			const directory = createFilesystemRuntimeSkillDirectoryV1({
				root: f.root,
				agentId: "agent-a",
				agentVersion: "version-a",
				generationId: "e".repeat(64),
				projections: [f.input],
			});
			await expect(
				directory.readSkill("workspace-summary", relativePath),
			).rejects.toThrow(RuntimeSkillDirectoryErrorV1);
		} finally {
			await removeFixture(f.root);
		}
	},
);

it("rejects a symlink at the manifest-listed SKILL.md", async () => {
	const f = await fixture();
	try {
		const directory = createFilesystemRuntimeSkillDirectoryV1({
			root: f.root,
			agentId: "agent-a",
			agentVersion: "version-a",
			generationId: "e".repeat(64),
			projections: [f.input],
		});
		const skillRoot = join(f.root, ".agents", "skills", "workspace-summary");
		const skillFile = join(skillRoot, "SKILL.md");
		const targetFile = join(f.root, "symlink-target");
		await chmod(f.root, 0o755);
		await writeFile(targetFile, content, { mode: 0o444 });
		await chmod(f.root, 0o555);
		await chmod(join(f.root, ".agents"), 0o755);
		await chmod(join(f.root, ".agents", "skills"), 0o755);
		await chmod(skillRoot, 0o755);
		await rm(skillFile);
		await symlink(targetFile, skillFile);
		await chmod(skillRoot, 0o555);
		expectNativeRejected(directory);
		await expect(
			directory.readSkill("workspace-summary", "SKILL.md"),
		).rejects.toThrow(RuntimeSkillDirectoryErrorV1);
	} finally {
		await removeFixture(f.root);
	}
});

it("rejects a hardlink at the manifest-listed SKILL.md", async () => {
	const f = await fixture();
	try {
		const directory = createFilesystemRuntimeSkillDirectoryV1({
			root: f.root,
			agentId: "agent-a",
			agentVersion: "version-a",
			generationId: "e".repeat(64),
			projections: [f.input],
		});
		const skillRoot = join(f.root, ".agents", "skills", "workspace-summary");
		const skillFile = join(skillRoot, "SKILL.md");
		const targetFile = join(f.root, "hardlink-target");
		await chmod(f.root, 0o755);
		await writeFile(targetFile, content, { mode: 0o444 });
		await chmod(f.root, 0o555);
		await chmod(join(f.root, ".agents"), 0o755);
		await chmod(join(f.root, ".agents", "skills"), 0o755);
		await chmod(skillRoot, 0o755);
		await rm(skillFile);
		await link(targetFile, skillFile);
		await chmod(skillRoot, 0o555);
		expectNativeRejected(directory);
		await expect(
			directory.readSkill("workspace-summary", "SKILL.md"),
		).rejects.toThrow(RuntimeSkillDirectoryErrorV1);
	} finally {
		await removeFixture(f.root);
	}
});

it("rejects a writable manifest-listed SKILL.md", async () => {
	const f = await fixture();
	try {
		const directory = createFilesystemRuntimeSkillDirectoryV1({
			root: f.root,
			agentId: "agent-a",
			agentVersion: "version-a",
			generationId: "e".repeat(64),
			projections: [f.input],
		});
		const skillRoot = join(f.root, ".agents", "skills", "workspace-summary");
		const skillFile = join(skillRoot, "SKILL.md");
		await chmod(skillFile, 0o644);
		expectNativeRejected(directory);
		await expect(
			directory.readSkill("workspace-summary", "SKILL.md"),
		).rejects.toThrow(RuntimeSkillDirectoryErrorV1);
	} finally {
		await removeFixture(f.root);
	}
});

it.each(["", ".agents", ".agents/skills", ".agents/skills/workspace-summary"])(
	"rejects a writable directory in native Skill path: %s",
	async (relativePath) => {
		const f = await fixture();
		try {
			const directory = createFilesystemRuntimeSkillDirectoryV1({
				root: f.root,
				agentId: "agent-a",
				agentVersion: "version-a",
				generationId: "e".repeat(64),
				projections: [f.input],
			});
			await chmod(join(f.root, relativePath), 0o755);
			expectNativeRejected(directory);
			await expect(
				directory.readSkill("workspace-summary", "SKILL.md"),
			).rejects.toThrow(RuntimeSkillDirectoryErrorV1);
		} finally {
			await removeFixture(f.root);
		}
	},
);

it("rejects a symlinked native Skill directory even when its target stays within the root", async () => {
	const f = await fixture();
	try {
		const directory = createFilesystemRuntimeSkillDirectoryV1({
			root: f.root,
			agentId: "agent-a",
			agentVersion: "version-a",
			generationId: "e".repeat(64),
			projections: [f.input],
		});
		const parent = join(f.root, ".agents/skills");
		const skill = join(parent, "workspace-summary");
		const target = join(parent, "linked-target");
		await chmod(parent, 0o755);
		await rename(skill, target);
		await symlink(target, skill);
		await chmod(parent, 0o555);
		expectNativeRejected(directory);
		await expect(
			directory.readSkill("workspace-summary", "SKILL.md"),
		).rejects.toThrow(RuntimeSkillDirectoryErrorV1);
	} finally {
		await removeFixture(f.root);
	}
});

it("applies the configured resource limit to native Skill entry reads", async () => {
	const f = await fixture();
	try {
		const directory = createFilesystemRuntimeSkillDirectoryV1({
			root: f.root,
			agentId: "agent-a",
			agentVersion: "version-a",
			generationId: "e".repeat(64),
			projections: [f.input],
			maximumResourceBytes: 4,
		});
		expectNativeRejected(directory);
		await expect(
			directory.readSkill("workspace-summary", "SKILL.md"),
		).rejects.toThrow(RuntimeSkillDirectoryErrorV1);
	} finally {
		await removeFixture(f.root);
	}
});

it.each(["missing", "digest-drift", "size-drift"])(
	"keeps a changed native entry unavailable: %s",
	async (fault) => {
		const f = await fixture();
		try {
			const directory = createFilesystemRuntimeSkillDirectoryV1({
				root: f.root,
				agentId: "agent-a",
				agentVersion: "version-a",
				generationId: "e".repeat(64),
				projections: [f.input],
			});
			const parent = join(f.root, ".agents/skills/workspace-summary");
			const file = join(parent, "SKILL.md");
			if (fault === "missing") {
				await chmod(parent, 0o755);
				await rm(file);
				await chmod(parent, 0o555);
			} else {
				await chmod(file, 0o644);
				await writeFile(
					file,
					fault === "digest-drift"
						? "x".repeat(Buffer.byteLength(content))
						: `${content}extra`,
				);
				await chmod(file, 0o444);
			}
			expectNativeRejected(directory);
		} finally {
			await removeFixture(f.root);
		}
	},
);

it("rejects a symlinked native root without following its alias", async () => {
	const f = await fixture();
	const alias = `${f.root}-alias`;
	try {
		await symlink(f.root, alias);
		const directory = createFilesystemRuntimeSkillDirectoryV1({
			root: alias,
			agentId: "agent-a",
			agentVersion: "version-a",
			generationId: "e".repeat(64),
			projections: [f.input],
		});
		expectNativeRejected(directory);
	} finally {
		await rm(alias, { force: true });
		await removeFixture(f.root);
	}
});
