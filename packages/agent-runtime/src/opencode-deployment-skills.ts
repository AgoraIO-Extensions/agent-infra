import { openPublishedDeploymentSkills } from "./published-deployment-skills.js";

export {
	publishedDeploymentReadActions as openCodeDeploymentReadActions,
	publishedDeploymentSkillInstructions as openCodeDeploymentSkillInstructions,
} from "./published-deployment-skills.js";

// Fold interior separators and "./" the way Linux Read does, preserving ".." and trailing slashes.
export function openCodeDeploymentReadPath(path: string) {
	return path.replace(/\/(?:\.?\/)+/g, "/");
}

export function openOpenCodeDeploymentSkills(
	input: Omit<
		Parameters<typeof openPublishedDeploymentSkills>[0],
		"bundledNames" | "includeReferences"
	>,
) {
	// OpenCode 1.19.0 ships this Skill even when a disk entry shadows it in Skill.all().
	return openPublishedDeploymentSkills({
		...input,
		includeReferences: "opencode",
		bundledNames: ["customize-opencode"],
	});
}
