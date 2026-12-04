export function workloadSkillFixtureV1(
	agentId: string,
	configurationRevision: number,
) {
	const digest = "a".repeat(64);
	const generationId = "b".repeat(64);
	const name = "test-skill";
	const targetPath = `.agents/skills/${name}`;
	const agentVersion = "version-1";
	const skillVersion = {
		schemaVersion: 1,
		skillId: "skill",
		skillVersionId: "version",
		provider: "system",
		version: "1.0.0",
		packageObjectVersion: "bytes",
		packageDigest: digest,
		manifestDigest: digest,
		signatureDigest: digest,
	};
	const grant = {
		schemaVersion: 1,
		tools: [],
		connections: [],
		fileRoots: [],
		networkOrigins: [],
		scripts: false,
	};
	const skill = {
		schemaVersion: 1,
		agentId,
		agentVersion,
		skillVersion,
		targetPath,
		readOnly: true,
		manifest: {
			schemaVersion: 1,
			name,
			version: "1.0.0",
			entryPath: "SKILL.md",
			files: [{ path: "SKILL.md", sizeBytes: 1, sha256: digest }],
			packageDigest: digest,
		},
		grant,
	};
	return {
		skills: [skill],
		skillGenerationId: generationId,
		skillAppliedBindings: JSON.stringify([
			{
				schemaVersion: 1,
				agentId,
				agentVersion,
				skillName: name,
				skillVersion,
				grant,
				configurationRevision,
				syncRevision: 1,
				state: "synced",
				failureReason: null,
				appliedReceipt: {
					schemaVersion: 1,
					agentId,
					agentVersion,
					skillName: name,
					configurationRevision,
					syncRevision: 1,
					skillVersionId: skillVersion.skillVersionId,
					generationId,
					packageDigest: digest,
					manifestDigest: digest,
					targetPath,
					readOnly: true,
				},
			},
		]),
	} as const;
}
