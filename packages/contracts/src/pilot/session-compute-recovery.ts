import { z } from "zod";

export const sessionComputeRecoveryPathV1 =
	"/internal/ops/session-compute-recovery";
// Include 24 binding pairs, 52 writer configurations, 48 Pod identities and
// 32 128-byte reasons. Each enclosing layer also allows an uncompressed member.
export const sessionRecoveryMaximumPlanBytesV1 = 48 * 1024;
export const sessionRecoveryMaximumArchiveBytesV1 = 52 * 1024;
export const sessionRecoveryMaximumRequestBytesV1 = 112 * 1024;
export const sessionComputeRecoveryAudienceV1 = (hash: string) =>
	`urn:agent-infra:session-compute-recovery:v1:${hash}`;
export const recoverySha256V1 = z.string().regex(/^[a-f0-9]{64}$/);
const sha40 = z.string().regex(/^[a-f0-9]{40}$/);
const id = z.string().regex(/^[1-9][0-9]{0,19}$/);
const uid = z.uuid();
const instant = z.iso.datetime().max(24);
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

const recoveryScope = z.strictObject({
	target: release,
	command: z.enum(["deploy", "rollback"]),
	bindings,
	approvalReasons: reasons,
});

export const SessionRecoveryPlanV1Schema = z.strictObject({
	run: id,
	attempt: id,
	executorSha: sha40,
	deploymentIdentity: productionDeployer,
	clusterUid: uid,
	namespaceUid: uid,
	deployed: release,
	...recoveryScope.shape,
});
export type SessionRecoveryPlanV1 = z.infer<typeof SessionRecoveryPlanV1Schema>;

const component = z.enum(["platform-api", "platform-worker"]);
const writerConfiguration = z.strictObject({
	component,
	sha256: recoverySha256V1,
	// A partial readback is bound for drift, but cannot prove writer admission.
	complete: z.literal(false).optional(),
});
const writerAdoption = z.strictObject({
	capabilityObservedThrough: instant,
	replicaSets: z.array(z.strictObject({ component, uid })).min(2).max(24),
});

export const SessionRecoveryWriterReadbackV1Schema = z.strictObject({
	observedAt: instant,
	boundarySha256: recoverySha256V1,
	clusterUid: uid,
	namespaceUid: uid,
	deployed: release,
	// Each live Deployment, ReplicaSet or Pod that may still execute the writer.
	live: z.array(writerConfiguration).min(2).max(48),
	// The native membership can include a Pod for which birth or immutable
	// inputs could not yet be established. It still prevents full coverage.
	pods: z
		.array(
			writerConfiguration.extend({
				uid,
				adoptedReplicaSetUid: uid.optional(),
			}),
		)
		.max(48)
		.optional(),
	adoption: writerAdoption.optional(),
	// Candidate and native fallback must be recognized by the adopted policy.
	target: z.array(writerConfiguration).length(2),
	atomicPeer: z.array(writerConfiguration).length(2),
});
export type SessionRecoveryWriterReadbackV1 = z.infer<
	typeof SessionRecoveryWriterReadbackV1Schema
>;

const retainedCapacity = SessionRecoveryBindingV1Schema.extend({
	resourceProfileRef: z.string().regex(/^[\x21-\x7e]{1,256}$/),
	maximumConcurrentExecutions: z.number().int().positive(),
	verifiedResourceHashes: z.array(recoverySha256V1).min(1).max(2),
});
export type SessionRecoveryRetainedCapacityV1 = z.infer<
	typeof retainedCapacity
>;

const request = {
	schemaVersion: z.literal(1),
	plan: SessionRecoveryPlanV1Schema,
	planSha256: recoverySha256V1,
	writerReadback: SessionRecoveryWriterReadbackV1Schema.optional(),
};
const sessionRecoveryPlanQueryV1Schema = z.strictObject({
	...request,
	phase: z.literal("plan"),
});
export const SessionRecoveryRequestV1Schema = z.discriminatedUnion("phase", [
	sessionRecoveryPlanQueryV1Schema,
	z.strictObject({
		...request,
		phase: z.literal("apply"),
		finalPlanSha256: recoverySha256V1,
		finalPlanArchive: z
			.base64()
			.min(1)
			.max(4 * Math.ceil(sessionRecoveryMaximumArchiveBytesV1 / 3)),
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
	writerObservedFrom: instant.optional(),
	writerObservedThrough: instant.optional(),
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

export const sessionRecoveryFinalPlanEntryV1 =
	"session-compute-recovery-plan.json";
/** The protected Plan job publishes the exact query and its projection together. */
export const SessionRecoveryFinalPlanV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	query: sessionRecoveryPlanQueryV1Schema,
	projection: SessionRecoveryProjectionV1Schema,
});
export type SessionRecoveryFinalPlanV1 = z.infer<
	typeof SessionRecoveryFinalPlanV1Schema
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
	scopes: z
		.array(
			recoveryScope.extend({
				writers: z
					.strictObject({
						configurations: z
							.array(
								writerConfiguration.extend({
									admissions: z.array(bindings.element).max(24),
									possibleAdmissions: z
										.array(bindings.element)
										.max(24)
										.optional(),
									processConfigurationSha256: recoverySha256V1.optional(),
									reserveAdmissions: z
										.array(bindings.element)
										.max(24)
										.optional(),
									reserveConfigurationSha256: recoverySha256V1.optional(),
									retainedCapacity: z
										.array(retainedCapacity)
										.max(48)
										.optional(),
								}),
							)
							.min(2)
							.max(64),
						target: z.array(writerConfiguration).length(2),
						atomicPeer: z.array(writerConfiguration).length(2),
						adoption: writerAdoption.optional(),
					})
					.optional(),
			}),
		)
		.min(1)
		.max(64),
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
				templateAdoptionSha256: recoverySha256V1,
			}),
		)
		.max(256),
});
export type SessionRecoveryInstallationV1 = z.infer<
	typeof SessionRecoveryInstallationV1Schema
>;

/** Installation facts from the adopted, read-only deployment configuration. */
export const SessionRecoveryInstallationMaterialV1Schema =
	SessionRecoveryInstallationV1Schema.omit({
		observedAt: true,
		configurationSha256: true,
	}).extend({ schemaVersion: z.literal(1) });

export const sessionRecoveryWriterArtifactNameV1 = (
	phase: "plan" | "apply",
	attempt: string,
	planSha256: string,
	writerSha256: string,
) =>
	`session-recovery-writer-${phase}-${attempt}-${planSha256}-${writerSha256}`;

export const SessionRecoveryErrorV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	code: z.literal("SESSION_COMPUTE_RECOVERY_UNAVAILABLE"),
});

export const sessionComputeRecoveryOpenApiPathsV1 = {
	[sessionComputeRecoveryPathV1]: {
		post: {
			operationId: "readSessionComputeRecoveryV1",
			summary:
				"Project the inventory of the approved original Session compute bindings",
			security: [{ productionDeploymentOidc: [] }],
			requestBody: {
				required: true,
				content: {
					"application/json": { schema: SessionRecoveryRequestV1Schema },
				},
			},
			responses: {
				200: {
					description: "Read-only projection",
					content: {
						"application/json": { schema: SessionRecoveryProjectionV1Schema },
					},
				},
				403: {
					description: "Authorization or Plan evidence refused",
					content: {
						"application/json": { schema: SessionRecoveryErrorV1Schema },
					},
				},
				503: {
					description: "Projection unavailable or observations drifted",
					content: {
						"application/json": { schema: SessionRecoveryErrorV1Schema },
					},
				},
			},
		},
	},
};
