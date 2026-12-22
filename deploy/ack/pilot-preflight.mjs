import { pathToFileURL } from "node:url";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		if (process.argv.length !== 3) throw new Error("PILOT_CANDIDATE_REQUIRED");
		process.umask(0o077);
		// The runtime's protected submit path requires the deployment's apply phase.
		// runPilotTemplatePreflightJob independently authenticates the dispatch.
		process.env.AGENT_INFRA_PRODUCTION_PHASE = "apply";
		const { runPilotTemplatePreflightJob } = await import("./template-model-preflight.mjs");
		const result = await runPilotTemplatePreflightJob(process.argv[2]);
		console.log(JSON.stringify(result));
	} catch (error) {
		// A candidate can include confidential runtime inputs. Never print it or an exception excerpt.
		console.error(/^PILOT_[A-Z_]+$/u.test(error?.message) ? error.message : "PILOT_PREFLIGHT_FAILED");
		process.exitCode = 1;
	}
}
