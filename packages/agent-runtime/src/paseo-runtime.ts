import {
	type PaseoStdioCandidateIdentityV1,
	PaseoStdioCandidateIdentityV1Schema,
} from "@agent-infra/contracts/runtime";
import { configurePaseoClaude } from "./claude-paseo.js";
import { configurePaseoOpenCode } from "./opencode-paseo.js";
import {
	configurePaseoCodex,
	type PaseoCodexRuntimeOptions,
} from "./paseo-codex-runtime.js";
import { verifyPaseoFixedSkill } from "./paseo-fixed-skill.js";
import {
	openWorkspaceSummary,
	type PaseoSessionSkill,
} from "./paseo-fixed-skill-invocation.js";
import {
	openPaseoSessionDriver,
	type PaseoDriverProfile,
	type PaseoSessionConnection,
} from "./paseo-session-runtime.js";
import { configurePaseoPi, type PaseoPiRuntimeOptions } from "./pi-paseo.js";
import {
	assertRegisteredProvider,
	type ProviderTemplate,
} from "./provider-registry.js";

const executableCandidate = PaseoStdioCandidateIdentityV1Schema.required({
	sourceCommit: true,
});

type PaseoRuntimeOptions = PaseoPiRuntimeOptions &
	Pick<
		PaseoCodexRuntimeOptions,
		"textOnly" | "authorizeModelAction" | "workspaceSummary"
	> & {
		readonly executable?: string;
		readonly pilotCodexSession?: true;
		readonly stdioCandidate?: PaseoStdioCandidateIdentityV1 & {
			sourceCommit: string;
		};
		readonly workspaceScope?: string;
		readonly paseoConnection?: PaseoSessionConnection;
	};

const profiles: Record<
	ProviderTemplate,
	(
		options: PaseoRuntimeOptions,
	) => PaseoDriverProfile | Promise<PaseoDriverProfile>
> = {
	codex: configurePaseoCodex,
	claude: configurePaseoClaude,
	pi: configurePaseoPi,
	opencode: (options) =>
		configurePaseoOpenCode({
			...options,
			executable: options.executable ?? "/opt/opencode/bin/opencode",
		}),
};

/** Opens the SDK path selected from the Host's verified deployment binding. */
export async function openPaseoRuntime(
	template: ProviderTemplate,
	options: PaseoRuntimeOptions,
) {
	assertRegisteredProvider(template, "paseo-sdk-pod");
	if (
		options.pilotCodexSession &&
		(template !== "codex" || options.stdioCandidate || options.paseoConnection)
	)
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	let fixedSkill: PaseoSessionSkill | undefined;
	if (options.workspaceSummary) {
		if (!options.pilotCodexSession || options.textOnly)
			throw new Error("RUNTIME_CONFIGURATION_INVALID");
		fixedSkill = await openWorkspaceSummary(
			options.workspaceSummary.read,
			options.configVersion,
		);
	}
	if (options.stdioCandidate !== undefined) {
		const candidate = executableCandidate.safeParse(options.stdioCandidate);
		if (!candidate.success || candidate.data.provider !== template)
			throw new Error("RUNTIME_CONFIGURATION_INVALID");
		fixedSkill = await verifyPaseoFixedSkill(
			template,
			candidate.data.sourceCommit,
		);
	}
	// A candidate requires its own verified explicit Skill source. Do not
	// preload Skills from the original SDK path through a provider bootstrap.
	const profileOptions = options.stdioCandidate
		? { ...options, deploymentSkillScope: undefined, skillDirectory: undefined }
		: options;
	return openPaseoSessionDriver(
		template,
		{
			...(await profiles[template](profileOptions)),
			pilotCodexSession: options.pilotCodexSession,
		},
		options.stdioCandidate,
		fixedSkill,
		options.paseoConnection,
	);
}
