import { createHash } from "node:crypto";
import { NativeMetadataProjectionV1Schema } from "@agent-infra/contracts/runtime";
import type { RuntimeDriverExecutionContextV1 } from "./driver.js";
import type { PaseoFixedSkillInstallation } from "./paseo-fixed-skill.js";
import type {
	PaseoPiSkillAcceptance,
	PaseoPiSkillParameter,
} from "./paseo-pi-skill.js";

export type PaseoPiSkillInvocation = {
	readonly authority: NonNullable<
		RuntimeDriverExecutionContextV1["nativeSkill"]
	>;
	readonly parameter: PaseoPiSkillParameter;
	readonly name: string;
	readonly submitted: Promise<boolean>;
	markSubmitted(): void;
	recordAcceptance(acceptance: PaseoPiSkillAcceptance): Promise<void>;
};

function digest(value: unknown) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function projectPaseoFixedSkill(
	skill: PaseoFixedSkillInstallation,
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
			"Present the result of one authorized read-only Connection query.",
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
