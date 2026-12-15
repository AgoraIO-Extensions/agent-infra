import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { DefaultArtifactClient } from "@actions/artifact";

export async function uploadSealedLog(client: Pick<DefaultArtifactClient, "uploadArtifact">, env: NodeJS.ProcessEnv) {
	const { LOG_NAME: name, RUNNER_TEMP: temp, GITHUB_RUN_ATTEMPT: attempt } = env;
	if (!name || !/^deploy-log-\d{1,20}-\d{1,4}-(plan|apply)$/u.test(name) ||
		!temp?.startsWith("/") || !attempt || !/^[1-9]\d*$/u.test(attempt))
		throw new Error("PRODUCTION_OPS_ARTIFACT_INPUT_INVALID");
	const root = join(temp, "production-ops");
	const file = join(root, name + ".sealed.b64");
	const info = lstatSync(file);
	if (!lstatSync(root).isDirectory() || !info.isFile() || info.nlink !== 1 || (info.mode & 0o777) !== 0o600 || !info.size)
		throw new Error("PRODUCTION_OPS_ARTIFACT_INVALID");
	const { id, size } = await client.uploadArtifact("production-ops-" + attempt, [file], root, { retentionDays: 1 });
	if (!id || !Number.isSafeInteger(id) || id < 1 || !size || !Number.isSafeInteger(size) || size < 1)
		throw new Error("PRODUCTION_OPS_ARTIFACT_UNCONFIRMED");
	console.log(`sealed artifact ${id} (${size} bytes)`);
}
