import { main } from "../production-deploy.ts";

const phase = process.env.INPUT_PHASE;
if (phase !== "plan" && phase !== "apply") throw new Error("DEPLOY_PHASE_INVALID");
const artifactEnvironment = {};
for (const key of ["ACTIONS_RESULTS_URL", "ACTIONS_RUNTIME_TOKEN", "ACTIONS_RUNTIME_URL"]) {
	artifactEnvironment[key] = process.env[key];
	delete process.env[key];
}
process.exitCode = await main(phase, process.env, artifactEnvironment);
