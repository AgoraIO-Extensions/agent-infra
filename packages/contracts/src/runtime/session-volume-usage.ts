import { z } from "zod";

export const sessionVolumeMountPath = "/workspace";
export const sessionVolumeUsagePath =
	"/internal/runtime/v1/session-volume-usage";
export const sessionVolumePodUidHeader = "x-agent-infra-session-pod-uid";

export const SessionVolumeUsageV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	usedBytes: z.number().int().nonnegative(),
	usedInodes: z.number().int().nonnegative(),
});
