import assert from "node:assert/strict";
import { test } from "node:test";
import {
	previewOidcEvidence,
	previewOriginalTaskHandles,
} from "../deploy/ack/preview-task-evidence.ts";
import { sha256 } from "../deploy/ack/preview-task-journey.ts";

const namespace = "agent-infra-preview-p2";
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64");
const origin = "https://preview-p2.example.test";
const owner = "acpt-owner";
const issuer = "https://oidc.example.test";
const oAuthReceipt = "a".repeat(64);
const live = {
	publicOrigin: origin,
	previewSlot: { slot: "p2" },
	platformWeb: { loginMode: "oidc" },
	configuration: {
		api: {
			"deployment-identities.json": encode({
				subjects: { owner: { userId: owner } },
			}),
			"oidc.json": encode({ issuer }),
		},
	},
};
const attestation = {
	origin,
	users: {
		owner: sha256(owner).slice(0, 16),
		boundInDeploymentIdentities: true,
	},
	receiptSha256: oAuthReceipt,
};
const certificate = {
	publicOrigin: origin,
	ingress: { host: new URL(origin).hostname },
};

test("p2 Task evidence reuses only the deployed OIDC subject for the p2 origin", () => {
	assert.equal(
		previewOidcEvidence("p2", live, attestation, certificate).ownerId,
		owner,
	);
	assert.throws(
		() => previewOidcEvidence("p5", live, attestation, certificate),
		/PREVIEW_ACCEPT_OIDC_EVIDENCE_INVALID/,
	);
	assert.throws(
		() =>
			previewOidcEvidence(
				"p2",
				live,
				{ ...attestation, origin: "https://preview-p1.example.test" },
				certificate,
			),
		/PREVIEW_ACCEPT_OIDC_EVIDENCE_INVALID/,
	);
	assert.throws(
		() =>
			previewOidcEvidence(
				"p2",
				live,
				{
					...attestation,
					users: { ...attestation.users, owner: "0".repeat(16) },
				},
				certificate,
			),
		/PREVIEW_ACCEPT_OIDC_EVIDENCE_INVALID/,
	);
});

test("a p2 retry rejects a receipt from another lane even if namespace resource ownership is copied", () => {
	const original = { run: "77", attempt: "1" };
	const current = {
		...original,
		slot: "p2",
		namespace,
		revision: 3,
		sourceSha: "b".repeat(40),
		version: null,
		oidcReceiptSha256: oAuthReceipt,
		issuerSha256: sha256(issuer),
	};
	const secret = {
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		immutable: true,
		metadata: {
			name: "preview-accept-77-1",
			namespace,
			ownerReferences: [
				{
					apiVersion: "v1",
					kind: "Namespace",
					name: namespace,
					uid: "install-uid",
				},
			],
		},
		data: {
			"receipt.json": encode({
				kind: "agent-infra-hosted-task-accept",
				...current,
				slot: "p5",
			}),
			"tasks.json": encode({}),
		},
	};
	assert.throws(
		() =>
			previewOriginalTaskHandles(original, current, "install-uid", {}, () =>
				JSON.stringify(secret),
			),
		/PREVIEW_ACCEPT_ORIGINAL_INVALID/,
	);
});
