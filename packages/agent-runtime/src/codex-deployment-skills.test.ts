import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import {
	codexBundledSkillNames,
	openCodexDeploymentSkills,
} from "./codex-deployment-skills.js";
import type { RuntimeFilesystemSkillDirectoryV1 } from "./skill-hub-directory.js";

it("selects verified file roots and keeps by-name collisions out of both catalogs", async () => {
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "codex-file-skills-")),
	);
	const file = (folder: string) =>
		join(root, ".agents", "skills", folder, "SKILL.md");
	try {
		for (const [folder, name] of [
			["owner", "weekly-report"],
			["collision", "shared"],
			["shadow", "installed"],
		] as const) {
			await mkdir(dirname(file(folder)), { recursive: true });
			await writeFile(
				file(folder),
				`---\nname: ${name}\ndescription: Weekly report\n---\nPrivate fixture body.\n`,
			);
		}
		await writeFile(
			join(root, ".agents", "sha256"),
			createHash("sha256").update("claimed fixture").digest("hex"),
		);
		const hubRoot = join(root, "hub");
		const versions = ["shared", "other"].map((name) => ({
			schemaVersion: 1 as const,
			name,
			version: "1.0.0",
			packageDigest: "a".repeat(64),
			manifestDigest: "b".repeat(64),
			targetPath: `.agents/skills/${name}`,
			readOnly: true as const,
		}));
		const hub: RuntimeFilesystemSkillDirectoryV1 = {
			generationId: "c".repeat(64),
			nativeRoot: hubRoot,
			findSkills: () => versions,
			nativeSkillPaths: () =>
				versions.map((v) => join(hubRoot, v.targetPath, "SKILL.md")),
			async readSkill() {
				throw new Error("Unexpected Hub resource read");
			},
		};
		const selection = await openCodexDeploymentSkills(
			root,
			"session-a",
			"session-a",
			{ name: "installed", root: "/fixed/skills" },
			hub,
		);
		expect(selection.roots).toEqual([
			join(hubRoot, ".agents/skills/other"),
			dirname(file("owner")),
		]);
		expect(selection.ownerEntries.map((entry) => entry.name)).toEqual([
			"weekly-report",
		]);
		expect(selection.conflictingNames.toSorted()).toEqual([
			"installed",
			"shared",
		]);
		const builtIn = await openCodexDeploymentSkills(
			root,
			"session-a",
			"session-a",
			undefined,
			undefined,
			async () =>
				codexBundledSkillNames(
					{
						data: [
							{
								cwd: root,
								errors: [],
								skills: [
									{ name: "weekly-report", scope: "system" },
									{ name: "shared", scope: "user" },
								],
							},
						],
					},
					root,
				),
		);
		expect(builtIn.conflictingBundledNames).toEqual(["weekly-report"]);
		expect(builtIn.ownerEntries.map((entry) => entry.name)).not.toContain(
			"weekly-report",
		);
		expect(() =>
			codexBundledSkillNames(
				{ data: [{ cwd: "/other", skills: [], errors: [] }] },
				root,
			),
		).toThrow();
		await expect(
			openCodexDeploymentSkills(root, "session-a", "session-b", undefined, hub),
		).rejects.toThrow("RUNTIME_AUTHORIZATION_DENIED");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
