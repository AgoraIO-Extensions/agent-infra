import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { NativeMetadataProjectionV1Schema } from "@agent-infra/contracts/runtime";
import type { CodexInstalledSkillDescriptorV1 } from "./codex-runtime-driver.js";
import { isCodexWorkspaceReadPath } from "./codex-workspace-read-tool.js";
import type { RuntimeDriverExecutionContextV1 } from "./driver.js";
import type { PaseoFixedSkillInstallation } from "./paseo-fixed-skill.js";
import type { PaseoSkillAcceptance } from "./paseo-skill-observation.js";

export type WorkspaceSummaryReader = () => Promise<
	CodexInstalledSkillDescriptorV1 | undefined
>;

/** Reuse the Host's protected image reader. A caller cannot supply a folder or replace a bound package. */
export async function openWorkspaceSummary(
	read: WorkspaceSummaryReader,
	configVersion: string,
) {
	const installed = await read();
	if (
		!installed ||
		installed.deployment.configVersion !== configVersion ||
		installed.manifest.name !== "workspace-summary" ||
		installed.manifest.entryPath !==
			"/opt/codex/agent-infra-skills/workspace-summary/SKILL.md"
	)
		throw new Error("RUNTIME_INSTALLED_SKILL_INVALID");
	const frozen = structuredClone(installed);
	const { manifest, deployment, manifestSha256 } = frozen;
	return {
		template: "codex" as const,
		source: { kind: "fixed-deployment" },
		sourceRevision: deployment.imageSourceRevision,
		nativeVersion: manifest.runtime.version,
		name: manifest.name,
		version: manifest.version,
		entryPath: manifest.entryPath,
		parameter: { name: "path" },
		packageSha256: manifest.packageDigest.sha256,
		manifestSha256,
		async revalidate() {
			if (!isDeepStrictEqual(frozen, await read()))
				throw new Error("RUNTIME_INSTALLED_SKILL_INVALID");
		},
	};
}

export type PaseoSessionSkill =
	| PaseoFixedSkillInstallation
	| Awaited<ReturnType<typeof openWorkspaceSummary>>;

export function validPaseoSkillParameter(
	skill: PaseoSessionSkill,
	value: string,
) {
	return "revalidate" in skill
		? isCodexWorkspaceReadPath(value) &&
				Buffer.byteLength(JSON.stringify(value)) <= 192
		: value === "format=brief" || value === "format=bullets";
}

export type PaseoFixedSkillInvocation = {
	readonly provider: "codex" | "claude" | "pi" | "opencode";
	readonly authority: NonNullable<
		RuntimeDriverExecutionContextV1["nativeSkill"]
	>;
	readonly parameter: string;
	readonly name: string;
	readonly submitted: Promise<boolean>;
	markSubmitted(): void;
	recordAcceptance(
		acceptance: PaseoSkillAcceptance,
		process?: string,
	): Promise<void>;
};

export function nativePaseoSkillName(skill: PaseoSessionSkill) {
	return skill.template === "pi" ? `skill:${skill.name}` : skill.name;
}

export async function awaitPaseoSkillSubmission(
	skill: PaseoFixedSkillInvocation | undefined,
) {
	if (!skill) return;
	if (!(await skill.submitted)) throw new Error("RUNTIME_AUTHORIZATION_DENIED");
	skill.authority.assertOperationCurrent();
}

function digest(value: unknown) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function projectPaseoFixedSkill(
	skill: PaseoSessionSkill,
	nativeSessionRef: string,
	configVersion: string,
	discovered: boolean,
) {
	const revision = digest([
		"paseo-fixed-skill-directory-v1",
		nativeSessionRef,
		configVersion,
		skill.template,
		skill.nativeVersion,
		skill.sourceRevision,
		skill.name,
		skill.version,
		skill.manifestSha256,
		skill.packageSha256,
		skill.parameter,
		discovered,
	]);
	const capability = {
		id: digest(["paseo-fixed-skill-v1", revision]),
		kind: "skill",
		name: skill.name,
		description:
			"revalidate" in skill
				? "传入当前会话中一个文本文件的相对路径，读取前 4096 字节并总结。"
				: "Present the result of one authorized read-only Connection query.",
		source: { name: skill.source.kind, version: skill.version },
		availability: "discovered",
	};
	return {
		revision,
		capability,
		projection: NativeMetadataProjectionV1Schema.parse({
			selector: "skills",
			revision,
			capabilities: discovered ? [capability] : [],
		}),
	};
}
