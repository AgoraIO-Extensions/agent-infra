import assert from "node:assert/strict";
import { test } from "node:test";
import { validatePreviewCapacity } from "../deploy/ack/preview-material.ts";

const capacity = {
	schemaVersion: 1,
	resourceProfileRef: "fixture",
	storageSize: "2Gi",
	storageClassName: "preview-storage",
	resources: {
		requests: { cpu: "500m", memory: "1Gi" },
		limits: { cpu: "1", memory: "2Gi" },
	},
	modelEgress: [{ port: 443, destination: { ip: "192.0.2.1" } }],
	dnsEgress: [
		{ namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
	],
};
const approved = { approvedRelayOrigin: "https://relay.example.test" };

test("preview validation requires bounded capacity and egress for the selected relay", () => {
	assert.doesNotThrow(() => validatePreviewCapacity(capacity, approved));
	for (const input of [
		{ ...capacity, modelEgress: [{ ...capacity.modelEgress[0], port: 80 }] },
		{
			...capacity,
			modelEgress: [
				{ ...capacity.modelEgress[0], destination: { ip: "0.0.0.0/0" } },
			],
		},
		{ ...capacity, dnsEgress: [{ namespace: "kube-system", podLabels: {} }] },
		{ ...capacity, storageClassName: "../p1" },
		{
			...capacity,
			resources: { ...capacity.resources, limits: { cpu: "2", memory: "2Gi" } },
		},
	]) {
		assert.throws(
			() => validatePreviewCapacity(input, approved),
			/PREVIEW_SLOT_CAPACITY_INVALID/,
		);
	}
	assert.throws(
		() =>
			validatePreviewCapacity(capacity, {
				approvedRelayOrigin: "http://relay.example.test",
			}),
		/PREVIEW_SLOT_CAPACITY_INVALID/,
	);
});
