import { existsSync } from "node:fs";
import { join } from "node:path";
import { profileKey } from "./preflight-results.ts";
import type { readProtectedProductionTemplatePreflight } from "./production-template-preflight-inputs.ts";
import { readCapacityResults } from "./retained-capacity.ts";
import { cacheResultReader } from "./template-preflight-cache-inputs.ts";
import { readCacheLedger } from "./template-preflight-cache-ledger.ts";
import { readTemplatePreflightCacheStatus } from "./template-preflight-cache-status.ts";
import { runPreparedRetainedPreflight } from "./template-preflight-retained-preparation.ts";

type ProtectedInputs = Awaited<ReturnType<typeof readProtectedProductionTemplatePreflight>>;

/** Measure only the missing retained targets under this Apply's existing protection and lease. */
export async function runProductionRetainedPreflight(
	input: ProtectedInputs,
	{ deploymentRoot, renderedFile, force }: { deploymentRoot: string; renderedFile: string; force: boolean },
) {
	const { inputs, proof, attempts, authorizeMeasurements, readRenderedManifest, readCheckedSettings } = input.retained;
	const { archiveRoot, releaseScoped, plan, env } = input;
	const read = cacheResultReader(archiveRoot);
	const profilesFile = join(inputs.imageDirectory ?? join(archiveRoot, "config"), profileKey);
	const results = readCapacityResults(existsSync(profilesFile) ? read(profilesFile) : undefined,
		hash => read(join(archiveRoot, "evidence", "capacity", hash + ".json")),
		(value, profiles) => {
			if (value === undefined) return [];
			if (!inputs.sdk) throw new Error("RETAINED_SDK_CAPACITY_INPUT_DRIFT");
			return inputs.sdk.parseRetainedSdkMeasurements(value, profiles);
		});
	// Ordinary cache reuse is bound by its profile and capacity receipt. SDK reuse also
	// requires the selected installation's existing template-validation adoption.
	const sameInstallation = !inputs.sdkPlan || (await readTemplatePreflightCacheStatus({
		root: deploymentRoot, environment: input.environment, rendered: renderedFile,
	})).sameInstallation;
	const authority = await input.readRetainedSdkAuthority();
	const ledger = await readCacheLedger(inputs);
	return runPreparedRetainedPreflight({
		...input, workerBindings: plan.workerBindings, compute: plan.compute, sdkCapacity: plan.sdkCapacity,
		renderedManifest: input.rendered, readRenderedManifest, readCheckedSettings, sdkPlan: Boolean(inputs.sdkPlan),
		selection: {
			targets: input.retainedTargets, results, sameInstallation,
			forceLegacy: force || env.AGENT_INFRA_PREFLIGHT_FORCE_RETAINED === "1",
			sdkAuthority: authority, ledger: ledger && { ...ledger, protectedApply: true },
		},
		authorizeMeasurements,
		storage: {
			proof, archiveRoot, releaseScoped, authority, attempts, explicitCompute: Boolean(plan.compute),
			requiresHistoricalOriginal: target => Boolean(authority?.originals.some(({ profile }) =>
				profile.imageDigest === target.binding.imageDigest)),
		},
	});
}
