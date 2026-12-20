import { createHash } from "node:crypto";
import {
	chmod,
	link,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { verifyPaseoFixedSkill } from "./paseo-fixed-skill.js";

const installed = "/opt/agent-infra-paseo-skills";
const entry = `${installed}/connection-result/SKILL.md`;
const revision = "386460ca608b7c6c5e54c9d4783b79b05dc7a69d";
const source = new URL("../../../deploy/runtime/skills/", import.meta.url);
const sha256 = (bytes: Buffer) =>
	createHash("sha256").update(bytes).digest("hex");

const fixture = vi.hoisted(() => ({
	root: "",
	uid: 0,
	gid: 0,
	effectiveUid: 1000,
	effectiveGid: 1000,
	writable: "",
}));
vi.mock("node:process", async (original) => ({
	...(await original<typeof import("node:process")>()),
	getuid: () => fixture.effectiveUid,
	getgid: () => fixture.effectiveGid,
}));
vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	const map = (path: string) => `${fixture.root}${path}`;
	const owner = <T extends { uid: number | bigint; gid: number | bigint }>(
		stat: T,
	) =>
		Object.assign(stat, {
			uid: typeof stat.uid === "bigint" ? BigInt(fixture.uid) : fixture.uid,
			gid: typeof stat.gid === "bigint" ? BigInt(fixture.gid) : fixture.gid,
		});
	return {
		...fs,
		lstat: async (path: string, options?: { bigint: true }) =>
			owner(
				options
					? await fs.lstat(map(path), options)
					: await fs.lstat(map(path)),
			),
		readdir: (path: string) => fs.readdir(map(path)),
		access: async (path: string) => {
			if (path !== fixture.writable)
				throw Object.assign(new Error(), { code: "EACCES" });
		},
		open: async (path: string, flags: number) => {
			const handle = await fs.open(map(path), flags);
			const stat = handle.stat.bind(handle);
			Object.defineProperty(handle, "stat", {
				value: async (options?: { bigint: true }) =>
					owner(options ? await stat(options) : await stat()),
			});
			return handle;
		},
	};
});

async function withInstallation(run: (manifest: Buffer) => Promise<void>) {
	fixture.root = await mkdtemp(`${tmpdir()}/paseo-fixed-skill-`);
	try {
		await mkdir(`${fixture.root}${installed}/connection-result`, {
			recursive: true,
		});
		const manifest = await readFile(
			new URL("paseo-fixed-skill.manifest.json", import.meta.url),
		);
		await writeFile(`${fixture.root}${installed}/manifest.json`, manifest, {
			mode: 0o444,
		});
		await writeFile(
			`${fixture.root}${entry}`,
			await readFile(new URL("connection-result/SKILL.md", source)),
			{ mode: 0o444 },
		);
		await writeFile(
			`${fixture.root}${installed}/build.json`,
			`${JSON.stringify({
				schemaVersion: 1,
				sourceRevision: revision,
				manifestSha256: sha256(manifest),
				packageSha256: JSON.parse(manifest.toString()).packageSha256,
			})}\n`,
			{ mode: 0o444 },
		);
		await chmod(`${fixture.root}${installed}/connection-result`, 0o555);
		await chmod(`${fixture.root}${installed}`, 0o555);
		await run(manifest);
	} finally {
		await chmod(`${fixture.root}${installed}`, 0o755);
		await chmod(`${fixture.root}${installed}/connection-result`, 0o755);
		await rm(fixture.root, { recursive: true, force: true });
	}
}

it("returns the same pinned skill inventory for the four protected templates", async () => {
	await withInstallation(async (manifest) => {
		for (const [template, version] of [
			["codex", "0.153.0"],
			["claude", "2.1.246"],
			["opencode", "1.19.6"],
			["pi", "0.99.0"],
		] as const) {
			const descriptor = await verifyPaseoFixedSkill(template, revision);
			expect(descriptor).toMatchObject({
				name: "connection-result",
				version: "1.0.0",
				nativeVersion: version,
				source: {
					kind: "fixed-deployment",
					repository: "AgoraIO-Extensions/agent-infra",
				},
				sourceRevision: revision,
				entryPath: entry,
				parameter: { name: "format", values: ["brief", "bullets"] },
				manifestSha256: sha256(manifest),
				files: [
					{
						path: "SKILL.md",
						sizeBytes: (await readFile(`${fixture.root}${entry}`)).length,
					},
				],
			});
			expect(Object.isFrozen(descriptor.files[0])).toBe(true);
		}
	});
});

it.each([
	["a different Git revision", "codex", "a".repeat(40)],
	[
		"a path in place of a template",
		"/tmp/connection-result" as "codex",
		revision,
	],
] as const)("rejects %s", async (_reason, template, sourceRevision) => {
	await withInstallation(async () => {
		await expect(
			verifyPaseoFixedSkill(template, sourceRevision),
		).rejects.toThrow("RUNTIME_PASEO_FIXED_SKILL_INVALID");
	});
});

it.each([
	[
		"root at runtime",
		() => {
			fixture.effectiveUid = 0;
		},
	],
	[
		"a foreign runtime group",
		() => {
			fixture.effectiveGid = 900;
		},
	],
	[
		"a foreign owner",
		() => {
			fixture.uid = 1000;
		},
	],
	[
		"a foreign group",
		() => {
			fixture.gid = 1000;
		},
	],
	[
		"effective write access",
		() => {
			fixture.writable = entry;
		},
	],
	["a replaceable parent", () => chmod(`${fixture.root}/opt`, 0o777)],
	["a writable file", () => chmod(`${fixture.root}${entry}`, 0o664)],
	[
		"a missing entry",
		async () => {
			await chmod(`${fixture.root}${installed}/connection-result`, 0o755);
			await rm(`${fixture.root}${entry}`);
			await chmod(`${fixture.root}${installed}/connection-result`, 0o555);
		},
	],
	[
		"an extra resource",
		async () => {
			await chmod(`${fixture.root}${installed}/connection-result`, 0o755);
			await writeFile(
				`${fixture.root}${installed}/connection-result/extra.txt`,
				"extra",
			);
			await chmod(`${fixture.root}${installed}/connection-result`, 0o555);
		},
	],
	[
		"the same length with a different SHA-256",
		async () => {
			const path = `${fixture.root}${entry}`;
			const bytes = await readFile(path);
			bytes[0] = 0;
			await chmod(path, 0o644);
			await writeFile(path, bytes);
			await chmod(path, 0o444);
		},
	],
	[
		"a mismatched build digest",
		async () => {
			const path = `${fixture.root}${installed}/build.json`;
			const original = (await readFile(path, "utf8")).replace(
				/"packageSha256":"[a-f0-9]{64}"/,
				`"packageSha256":"${"f".repeat(64)}"`,
			);
			await chmod(path, 0o644);
			await writeFile(path, original);
			await chmod(path, 0o444);
		},
	],
	[
		"a reformatted manifest with a matching build digest",
		async (manifest: Buffer) => {
			const altered = Buffer.from(
				manifest
					.toString()
					.replace('"brief", "bullets"', '"brief",\t"bullets"'),
			);
			expect(altered.length).toBe(manifest.length);
			expect(sha256(altered)).not.toBe(sha256(manifest));
			const buildPath = `${fixture.root}${installed}/build.json`;
			const build = (await readFile(buildPath, "utf8")).replace(
				sha256(manifest),
				sha256(altered),
			);
			for (const [path, bytes] of [
				[`${fixture.root}${installed}/manifest.json`, altered],
				[buildPath, build],
			] as const) {
				await chmod(path, 0o644);
				await writeFile(path, bytes);
				await chmod(path, 0o444);
			}
		},
	],
	[
		"a mismatched manifest source",
		async (manifest: Buffer) => {
			const path = `${fixture.root}${installed}/manifest.json`;
			await chmod(path, 0o644);
			await writeFile(
				path,
				manifest.toString().replace("AgoraIO-Extensions", "AnotherOrg-Sources"),
			);
			await chmod(path, 0o444);
		},
	],
])("rejects %s", async (_reason, change) => {
	await withInstallation(async (manifest) => {
		try {
			await change(manifest);
			await expect(verifyPaseoFixedSkill("codex", revision)).rejects.toThrow(
				"RUNTIME_PASEO_FIXED_SKILL_INVALID",
			);
		} finally {
			Object.assign(fixture, {
				uid: 0,
				gid: 0,
				effectiveUid: 1000,
				effectiveGid: 1000,
				writable: "",
			});
		}
	});
});

it.each([symlink, link])(
	"rejects a link into the legacy Codex root even when the bytes match",
	async (makeLink) => {
		await withInstallation(async () => {
			const legacy = `${fixture.root}/opt/codex/agent-infra-skills/workspace-summary`;
			const legacyEntry = `${legacy}/SKILL.md`;
			const path = `${fixture.root}${entry}`;
			await mkdir(legacy, { recursive: true });
			await writeFile(legacyEntry, await readFile(path), { mode: 0o444 });
			await chmod(`${fixture.root}${installed}/connection-result`, 0o755);
			await rm(path);
			await makeLink(legacyEntry, path);
			await chmod(`${fixture.root}${installed}/connection-result`, 0o555);
			await expect(verifyPaseoFixedSkill("codex", revision)).rejects.toThrow(
				"RUNTIME_PASEO_FIXED_SKILL_INVALID",
			);
		});
	},
);
