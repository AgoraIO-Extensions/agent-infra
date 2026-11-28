import { dirname, join } from "node:path";
import { z } from "zod";
import { RuntimeHostError } from "./errors.js";
import { openPublishedDeploymentSkills } from "./published-deployment-skills.js";
import type { RuntimeFilesystemSkillDirectoryV1 } from "./skill-hub-directory.js";

export async function openCodexDeploymentSkills(
	root: string,
	scope: string,
	sessionScope: string,
	fixed: { name: string; root: string } | undefined,
	hub: RuntimeFilesystemSkillDirectoryV1 | undefined,
	readBundledNames?: () => Promise<readonly string[]>,
) {
	const published = await openPublishedDeploymentSkills({
		root,
		scope,
		sessionScope,
		hub,
		bundledNames: fixed ? [fixed.name] : [],
	});
	const conflicts = new Set(published.conflictingNames);
	const ownerNames = new Set([
		...published.entries.map((entry) => entry.name),
		...conflicts,
	]);
	const conflictingBundledNames =
		ownerNames.size && readBundledNames
			? (await readBundledNames()).filter((name) => ownerNames.has(name))
			: [];
	for (const name of conflictingBundledNames) conflicts.add(name);
	const ownerEntries = published.entries.filter(
		(entry) => !conflicts.has(entry.name),
	);
	const hubEntries = hub?.findSkills() ?? [];
	const hubRoot = hub?.nativeRoot ?? "/opt/agent-infra-skill-hub";
	const hubPaths = hubEntries.some((entry) => conflicts.has(entry.name))
		? new Set(hub?.nativeSkillPaths?.())
		: undefined;
	// With a collision, keep the other Hub packages available through their verified entry roots.
	const hubRoots = hubPaths
		? hubEntries
				.filter((entry) => !conflicts.has(entry.name))
				.map((entry) => {
					const path = join(hubRoot, entry.targetPath, "SKILL.md");
					if (!hubPaths.has(path))
						throw new RuntimeHostError(
							"RUNTIME_SKILL_DIRECTORY_UNAVAILABLE",
							"Installed Skill directory is unavailable",
							503,
						);
					return dirname(path);
				})
		: hub
			? [join(hubRoot, ".agents/skills")]
			: [];
	return {
		ownerEntries,
		conflictingNames: [...conflicts],
		conflictingBundledNames,
		roots: [
			...(fixed && !conflicts.has(fixed.name) ? [fixed.root] : []),
			...hubRoots,
			...ownerEntries.map((entry) => dirname(entry.path)),
		],
	};
}

const nativeCatalog = z.object({
	data: z.tuple([
		z.object({
			cwd: z.string(),
			errors: z.array(z.unknown()).length(0),
			skills: z.array(z.object({ name: z.string(), scope: z.string() })),
		}),
	]),
});

/** Read the fixed native directory before adding the deployment roots. */
export function codexBundledSkillNames(
	response: unknown,
	cwd: string,
): string[] {
	const result = nativeCatalog.safeParse(response);
	if (!result.success || result.data.data[0].cwd !== cwd)
		throw new Error("RUNTIME_SKILL_DIRECTORY_UNAVAILABLE");
	return result.data.data[0].skills
		.filter((skill) => skill.scope === "system")
		.map((skill) => skill.name);
}
