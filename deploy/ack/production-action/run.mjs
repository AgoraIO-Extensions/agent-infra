import { main } from "../production-deploy.ts";
import { detachArtifactEnvironment } from "./artifact-environment.ts";

const phase = process.env.INPUT_PHASE;
if (phase !== "plan" && phase !== "apply") throw new Error("DEPLOY_PHASE_INVALID");
process.exitCode = await main(phase, process.env, detachArtifactEnvironment(process.env));
