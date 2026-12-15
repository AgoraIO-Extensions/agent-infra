import { DefaultArtifactClient } from "@actions/artifact";
import { uploadSealedLog } from "./upload.ts";

try {
	await uploadSealedLog(new DefaultArtifactClient(), process.env);
} catch {
	console.error("PRODUCTION_OPS_ARTIFACT_UPLOAD_FAILED");
	process.exitCode = 1;
}
