import { z } from "zod";

const uuid = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const imageDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const number = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const positive = z.string().regex(/^[1-9][0-9]{0,19}$/u);
const attempt = z.strictObject({ runId: positive, attempt: positive });
const role = z.strictObject({
	image: z.string().regex(/^[a-z0-9][a-z0-9./:-]{0,511}@sha256:[a-f0-9]{64}$/u),
	assemblySha256: sha,
	configurationUid: uuid,
});

export const PreviewCandidateAdoptionReceiptV1Schema = z
	.strictObject({
		schemaVersion: z.literal(1),
		slot: z.enum(["p2", "p3", "p4", "p5"]),
		namespace: z.string().regex(/^agent-infra-preview-p[2-5]$/u),
		namespaceUid: uuid,
		installationId: uuid,
		clusterUid: uuid,
		markerUid: uuid,
		release: z.literal("agent-infra"),
		revision: number,
		source: z.string().regex(/^[a-f0-9]{40}$/u),
		agentId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u),
		configurationRevision: number,
		runtimeRevision: number,
		imageDigest,
		scopeSha256: sha,
		validUntil: number,
		bindingSha256: sha,
		archiveSha256: sha,
		manifestSha256: sha,
		plan: attempt,
		installed: attempt,
		verified: attempt,
		scopeRelease: attempt,
		api: role,
		worker: role,
	})
	.refine(
		(receipt) => receipt.namespace === `agent-infra-preview-${receipt.slot}`,
	);

const decision = {
	instance: uuid,
	process: uuid,
	decision: uuid,
	issuedAt: number,
	operation: z.string().regex(/^[a-z][a-z.-]{1,63}$/u),
};
export const PreviewCandidateDecisionRequestV1Schema = z.discriminatedUnion(
	"action",
	[
		z.strictObject({ action: z.literal("acquire"), ...decision }),
		z.strictObject({ action: z.literal("release"), ...decision, token: uuid }),
	],
);
export const PreviewCandidateDecisionResponseV1Schema = z.strictObject({
	decision: uuid,
	token: uuid,
	receipt: PreviewCandidateAdoptionReceiptV1Schema,
});

export function parsePreviewCandidateDecisionRequestV1(input: unknown) {
	return PreviewCandidateDecisionRequestV1Schema.safeParse(input);
}

export const previewCandidateDecisionPath =
	"/internal/worker/v1/preview-candidate-decision";

export const previewCandidateDecisionOpenApiPathsV1 = {
	[previewCandidateDecisionPath]: {
		post: {
			operationId: "coordinatePreviewCandidateDecisionV1",
			requestBody: {
				required: true,
				content: {
					"application/json": {
						schema: PreviewCandidateDecisionRequestV1Schema,
					},
				},
			},
			responses: {
				"200": {
					description:
						"Current adoption receipt and the original decision token.",
					content: {
						"application/json": {
							schema: PreviewCandidateDecisionResponseV1Schema,
						},
					},
				},
				"204": {
					description: "The original decision reached a confirmed endpoint.",
				},
				"403": {
					description:
						"This installation's API service credential is required.",
				},
				"405": { description: "The operation requires POST." },
				"503": { description: "The current decision could not be confirmed." },
			},
		},
	},
} as const;
