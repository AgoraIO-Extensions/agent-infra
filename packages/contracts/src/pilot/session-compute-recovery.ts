import { z } from "zod";

export const sessionComputeRecoveryPathV1 =
	"/internal/ops/session-compute-recovery";
export const sessionComputeRecoveryAudienceV1 = (hash: string) =>
	`urn:agent-infra:session-compute-recovery:v1:${hash}`;
export const recoverySha256V1 = z.string().regex(/^[a-f0-9]{64}$/);
const sha40 = z.string().regex(/^[a-f0-9]{40}$/);
const id = z.string().regex(/^[1-9][0-9]{0,19}$/);
const uid = z.uuid();
const instant = z.iso.datetime();
const revision = z.number().int().positive();
const productionDeployer = z.literal(
	"system:serviceaccount:agent-infra-deployer:production-deployer",
);
const reasons = z.array(z.string().regex(/^[a-z0-9-]{1,128}$/)).max(32);
const release = z.strictObject({
	revision,
	receiptSha256: recoverySha256V1,
	sourceSha: sha40,
});

export const SessionRecoveryBindingV1Schema = z.strictObject({
	resourceConfigurationHash: recoverySha256V1,
	compute: z.enum(["eci", "acs"]),
	sourceSha: sha40,
	imageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});
export type SessionRecoveryBindingV1 = z.infer<
	typeof SessionRecoveryBindingV1Schema
>;

export function sameSessionRecoveryBindingV1(
	left: SessionRecoveryBindingV1,
	right: SessionRecoveryBindingV1,
) {
	return (
		left.resourceConfigurationHash === right.resourceConfigurationHash &&
		left.imageDigest === right.imageDigest &&
		left.compute === right.compute &&
		left.sourceSha === right.sourceSha
	);
}

const bindings = z.array(SessionRecoveryBindingV1Schema).min(1).max(24);

export const SessionRecoveryPlanV1Schema = z.strictObject({
	run: id,
	attempt: id,
	executorSha: sha40,
	deploymentIdentity: productionDeployer,
	clusterUid: uid,
	namespaceUid: uid,
	deployed: release,
	target: release,
	command: z.enum(["deploy", "rollback"]),
	bindings,
	approvalReasons: reasons,
});
export type SessionRecoveryPlanV1 = z.infer<typeof SessionRecoveryPlanV1Schema>;

const request = {
	schemaVersion: z.literal(1),
	plan: SessionRecoveryPlanV1Schema,
	planSha256: recoverySha256V1,
};
export const SessionRecoveryRequestV1Schema = z.discriminatedUnion("phase", [
	z.strictObject({ ...request, phase: z.literal("plan") }),
	z.strictObject({
		...request,
		phase: z.literal("apply"),
		finalPlanSha256: recoverySha256V1,
	}),
]);
export type SessionRecoveryRequestV1 = z.infer<
	typeof SessionRecoveryRequestV1Schema
>;

export const SessionRecoveryConclusionV1Schema = z.enum([
	"present",
	"absent",
	"unknown",
]);
export type SessionRecoveryConclusionV1 = z.infer<
	typeof SessionRecoveryConclusionV1Schema
>;

export const SessionRecoveryProjectionV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	requestSha256: recoverySha256V1,
	configurationSha256: recoverySha256V1,
	observationSha256: recoverySha256V1,
	observedAt: instant,
	bindings: z
		.array(
			SessionRecoveryBindingV1Schema.extend({
				allocation: SessionRecoveryConclusionV1Schema,
				writer: SessionRecoveryConclusionV1Schema,
			}),
		)
		.min(1)
		.max(24),
});
export type SessionRecoveryProjectionV1 = z.infer<
	typeof SessionRecoveryProjectionV1Schema
>;

/** Registered by the protected Plan job before the read, and in the final Plan artifact after it. */
export const sessionRecoveryArtifactNameV1 = (
	kind: "query" | "plan",
	attempt: string,
	planSha256: string,
) => `session-recovery-${kind}-${attempt}-${planSha256}`;

export const SessionRecoveryInstallationV1Schema = z.strictObject({
	deploymentIdentity: productionDeployer,
	clusterUid: uid,
	namespaceUid: uid,
	deployed: release,
	// Effective API/Worker configuration and authorization, including rolling
	// versions. The readback source must bind these to the live installation.
	configurationSha256: recoverySha256V1,
	observedAt: instant,
	historyComplete: z.boolean(),
	history: z
		.array(
			SessionRecoveryBindingV1Schema.extend({
				releaseReceiptSha256: recoverySha256V1,
				capacityEvidenceSha256: recoverySha256V1,
				capacityExpiresAt: instant,
			}),
		)
		.max(256),
	writerAdmissions: z.array(SessionRecoveryBindingV1Schema).max(256),
	// Only present when authoritative writer admission and fencing cover the
	// entire affected scope, including old instances and in-flight writes.
	writerFenceSha256: recoverySha256V1.optional(),
});
export type SessionRecoveryInstallationV1 = z.infer<
	typeof SessionRecoveryInstallationV1Schema
>;
