import { randomBytes, randomUUID } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import {
	publishMaintenanceView,
	verifyMaintenanceView,
} from "./maintenance-view.js";

it.runIf(process.platform === "linux").each([
	["claude", "CLAUDE.md"],
	["codex", "AGENTS.md"],
	["opencode", "AGENTS.md"],
] as const)(
	"publishes only the fixed %s project document %s into an already mounted native view",
	async (template, document) => {
		const base = await mkdtemp(join(tmpdir(), "native-project-view-"));
		const source = join(base, "source");
		const views = join(base, "views");
		const sandbox = randomUUID();
		const prewarmed = join(views, sandbox, `${template}-project`);
		try {
			await mkdir(prewarmed, { recursive: true });
			await mkdir(source);
			await writeFile(join(source, document), "saved before claim");
			await writeFile(join(source, "other-file"), "unrelated");
			const digest = await publishMaintenanceView(
				source,
				views,
				sandbox,
				template,
			);
			expect(await readdir(prewarmed)).toEqual([document]);
			expect(await readFile(join(prewarmed, document), "utf8")).toBe(
				"saved before claim",
			);
			await writeFile(join(source, document), "later");
			expect(
				await verifyMaintenanceView(views, sandbox, digest, template),
			).toBe(digest);
			expect(await readFile(join(prewarmed, document), "utf8")).toBe(
				"saved before claim",
			);
			await rm(join(source, document));
			await symlink("other-file", join(source, document));
			const next = randomUUID();
			await publishMaintenanceView(source, views, next, template);
			expect(await readdir(join(views, next, `${template}-project`))).toEqual(
				[],
			);
		} finally {
			await rm(base, { recursive: true, force: true });
		}
	},
);

it.runIf(process.platform === "linux")(
	"publishes complete bytes once per Sandbox, including competing writers",
	async () => {
		const base = await mkdtemp(join(tmpdir(), "maint-view-"));
		const source = join(base, "source");
		const views = join(base, "views");
		const old = randomUUID();
		const later = randomUUID();
		const bytes = randomBytes(3 * 1024 * 1024 + 79);
		try {
			await mkdir(source);
			await mkdir(views);
			await mkdir(join(source, "目录"));
			const file = "目录/custom.file";
			await writeFile(join(source, file), bytes);
			await symlink(file, join(source, "link"));
			const capture = () => publishMaintenanceView(source, views, old);
			const [a, b] = await Promise.all([capture(), capture()]);
			expect(a).toEqual(b);
			const copied = await readFile(
				join(views, old, "published", "files", "link"),
			);
			expect(copied.equals(bytes)).toBe(true);
			await writeFile(join(source, file), "next");
			expect(await capture()).toBe(a);
			const laterHash = await publishMaintenanceView(source, views, later);
			expect(laterHash).not.toBe(a);
			expect(
				await readFile(join(views, later, "published", "files", file), "utf8"),
			).toBe("next");
			await writeFile(
				join(views, later, "published", "files", file),
				"tampered",
			);
			await expect(
				verifyMaintenanceView(views, later, laterHash),
			).rejects.toThrow();
			await symlink("../views", join(source, "outside"));
			await expect(
				publishMaintenanceView(source, views, randomUUID()),
			).rejects.toThrow();
		} finally {
			await rm(base, { recursive: true, force: true });
		}
	},
);

it.runIf(process.platform === "linux")(
	"opens a new view while an editor saves the same file by rename",
	async () => {
		const base = await mkdtemp(join(tmpdir(), "maint-save-"));
		const source = join(base, "source");
		const views = join(base, "views");
		const sandbox = randomUUID();
		let saving = true;
		let saves = 0;
		try {
			await mkdir(source);
			await mkdir(views);
			await writeFile(join(source, "AGENTS.md"), "A");
			await writeFile(join(source, "asset"), randomBytes(4 * 1024 * 1024));
			const edit = async () => {
				while (saving) {
					await writeFile(join(base, "edit"), ++saves % 2 === 0 ? "A" : "B");
					await rename(join(base, "edit"), join(source, "AGENTS.md"));
				}
			};
			const writing = edit();
			let digest: string;
			try {
				digest = await publishMaintenanceView(source, views, sandbox);
			} finally {
				saving = false;
				await writing;
			}
			expect(saves).toBeGreaterThan(0);
			expect(["A", "B"]).toContain(
				await readFile(
					join(views, sandbox, "published", "files", "AGENTS.md"),
					"utf8",
				),
			);
			expect(await verifyMaintenanceView(views, sandbox, digest)).toBe(digest);
		} finally {
			await rm(base, { recursive: true, force: true });
		}
	},
);

it.runIf(process.platform === "linux").each([
	["claude", "claude"],
	["codex", "codex"],
	["codex", { withSkillReferences: "codex" }],
	["claude", { withSkillReferences: "claude" }],
	["opencode", "opencode"],
	["opencode", { withSkillReferences: "opencode" }],
	["pi", "pi"],
	["pi", { withSkillReferences: "pi" }],
] as const)(
	"publishes regular %s Skill files from the originally claimed view (%j)",
	async (native, selection) => {
		const references = typeof selection !== "string";
		const base = await mkdtemp(join(tmpdir(), "published-skill-view-"));
		const source = join(base, "source");
		const views = join(base, "views");
		const sandbox = randomUUID();
		const path = ".agents/skills/weekly-report";
		const sourceEntry = join(source, path, "SKILL.md");
		const project = `${native}-project`;
		const mount = join(views, sandbox, project);
		try {
			await mkdir(join(source, path), { recursive: true });
			await mkdir(join(source, ".agents/skills/linked"), { recursive: true });
			await symlink(
				"../weekly-report/SKILL.md",
				join(source, ".agents/skills/linked/SKILL.md"),
			);
			await symlink("weekly-report", join(source, ".agents/skills/alias"));
			const projectDocument = native === "claude" ? "CLAUDE.md" : "AGENTS.md";
			await writeFile(join(source, projectDocument), "Project instructions");
			await writeFile(sourceEntry, "saved before claim");
			const reference = "周报栏目";
			await writeFile(join(source, path, reference), "Release blockers");
			await symlink(reference, join(source, path, "alias"));
			await writeFile(join(source, path, "binary"), Buffer.from([0, 255]));
			await writeFile(join(source, ".agents/sha256"), "creator-controlled");
			await writeFile(
				join(source, ".agents", `${native}-references.json`),
				"user file",
			);
			await mkdir(mount, { recursive: true });
			const publish = () =>
				publishMaintenanceView(source, views, sandbox, selection);
			const [digest, concurrent] = await Promise.all([publish(), publish()]);
			expect(concurrent).toBe(digest);
			expect((await readdir(mount)).sort()).toEqual([
				".agents",
				projectDocument,
			]);
			expect(await readFile(join(mount, projectDocument), "utf8")).toBe(
				"Project instructions",
			);
			expect(await readdir(join(mount, ".agents/skills"))).toEqual([
				"weekly-report",
			]);
			expect((await readdir(join(mount, path))).sort()).toEqual(
				references ? ["SKILL.md", reference] : ["SKILL.md"],
			);
			expect(await readFile(join(mount, ".agents/sha256"), "utf8")).toBe(
				digest,
			);
			if (references) {
				const inventory = JSON.parse(
					await readFile(
						join(mount, ".agents", `${native}-references.json`),
						"utf8",
					),
				);
				expect(inventory).toEqual({
					viewDigest: digest,
					resources: [
						[
							`weekly-report/${reference}`,
							expect.stringMatching(/^[0-9a-f]{64}$/),
						],
					],
				});
			}
			await writeFile(sourceEntry, "later");
			await writeFile(join(source, path, reference), "Customer requests");
			expect(
				await verifyMaintenanceView(views, sandbox, digest, selection),
			).toBe(digest);
			expect(await readFile(join(mount, path, "SKILL.md"), "utf8")).toBe(
				"saved before claim",
			);
			if (references)
				expect(await readFile(join(mount, path, reference), "utf8")).toBe(
					"Release blockers",
				);
			const next = randomUUID();
			await publishMaintenanceView(source, views, next, selection);
			expect(
				await readFile(join(views, next, project, path, "SKILL.md"), "utf8"),
			).toBe("later");
			if (references)
				expect(
					await readFile(join(views, next, project, path, reference), "utf8"),
				).toBe("Customer requests");
		} finally {
			await rm(base, { recursive: true, force: true });
		}
	},
);

it.runIf(process.platform === "linux")(
	"publishes Codex reference documents using the native case-sensitive declaration paths",
	async () => {
		const base = await mkdtemp(join(tmpdir(), "codex-reference-names-"));
		const source = join(base, "source");
		const views = join(base, "views");
		const sandbox = randomUUID();
		const skill = ".agents/skills/weekly-report";
		const references = [
			"docs/skill.md",
			"Agents/openai.yaml",
			"agents/OPENAI.yaml",
			"docs/agents/openai.yaml",
			".codex-plugin/guide.md",
			".CODEX-PLUGIN/plugin.json",
			".claude-plugin/PLUGIN.json",
			".cursor-plugin/examples/plugin.json",
		];
		const declarations = [
			"docs/SKILL.md",
			"agents/openai.yaml",
			".codex-plugin/plugin.json",
			".claude-plugin/plugin.json",
			"docs/.cursor-plugin/plugin.json",
		];
		try {
			for (const name of ["SKILL.md", ...references, ...declarations]) {
				const file = join(source, skill, name);
				await mkdir(dirname(file), { recursive: true });
				await writeFile(file, name);
			}
			const digest = await publishMaintenanceView(
				source,
				views,
				sandbox,
				"codex",
			);
			await verifyMaintenanceView(views, sandbox, digest, {
				withSkillReferences: "codex",
			});
			const project = join(views, sandbox, "codex-project", skill);
			for (const name of references)
				expect(await readFile(join(project, name), "utf8")).toBe(name);
			for (const name of declarations)
				await expect(readFile(join(project, name))).rejects.toMatchObject({
					code: "ENOENT",
				});
		} finally {
			await rm(base, { recursive: true, force: true });
		}
	},
);
