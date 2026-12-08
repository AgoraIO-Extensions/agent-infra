import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
	recoverySha256V1,
	SessionRecoveryInstallationMaterialV1Schema,
} from "@agent-infra/contracts/pilot";
import { z } from "zod";
import type { SessionComputeRecoveryDeploymentV1 } from "./session-compute-recovery.js";

const configuration = z.strictObject({ installationSha256: recoverySha256V1 });

/** The adopted deployment fixes the material and its digest outside the request. */
export function bindSessionComputeRecoveryDeploymentV1(
	configurationModule: string,
	input: unknown,
): SessionComputeRecoveryDeploymentV1 {
	const options = configuration.safeParse(input);
	if (!options.success)
		throw new Error("PLATFORM_SESSION_RECOVERY_CONFIGURATION_INVALID");
	const material = new URL(
		"./session-compute-recovery.json",
		configurationModule,
	);

	return {
		async readInstallation(signal) {
			const bytes = await readFile(material, { signal });
			const configurationSha256 = createHash("sha256")
				.update(bytes)
				.digest("hex");
			if (
				bytes.byteLength > 1024 * 1024 ||
				configurationSha256 !== options.data.installationSha256
			)
				throw new Error("RECOVERY_MOUNT_DRIFT");
			const { schemaVersion: _, ...installed } =
				SessionRecoveryInstallationMaterialV1Schema.parse(
					JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
				);
			return {
				...installed,
				configurationSha256,
				observedAt: new Date().toISOString(),
			};
		},
	};
}
