import { configurePaseoClaude } from "./claude-paseo.js";
import { configurePaseoOpenCode } from "./opencode-paseo.js";
import {
	configurePaseoCodex,
	type PaseoCodexRuntimeOptions,
} from "./paseo-codex-runtime.js";
import {
	openPaseoSessionDriver,
	type PaseoDriverProfile,
} from "./paseo-session-runtime.js";
import { configurePaseoPi, type PaseoPiRuntimeOptions } from "./pi-paseo.js";
import {
	assertRegisteredProvider,
	type ProviderTemplate,
} from "./provider-registry.js";

type PaseoRuntimeOptions = PaseoPiRuntimeOptions &
	Pick<PaseoCodexRuntimeOptions, "textOnly" | "authorizeModelAction"> & {
		readonly executable?: string;
		readonly stdioCandidate?: { validUntil: number };
		readonly workspaceScope?: string;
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
	// A candidate requires its own verified explicit Skill source. Do not
	// preload Skills from the original SDK path through a provider bootstrap.
	const profileOptions = options.stdioCandidate
		? { ...options, deploymentSkillScope: undefined, skillDirectory: undefined }
		: options;
	return openPaseoSessionDriver(
		template,
		await profiles[template](profileOptions),
		options.stdioCandidate,
	);
}
