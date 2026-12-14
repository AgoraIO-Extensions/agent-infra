import assert from "node:assert/strict";
import test from "node:test";
import { previewCandidateReleaseCoordinator } from "../deploy/ack/preview-candidate-adoption.ts";
import {
	previewCandidateAdoptionCoordinator,
	previewCandidateAdoptionMarker,
	previewCandidateAdoptionReceiptKey,
	previewCandidateSha256,
} from "../packages/model-catalog/src/preview-candidate-adoption.ts";

const uid = "12345678-abcd-1234-abcd-123456abcdef";
const reader = "abcdefgh".replace(/./g, "a") + "-abcd-1234-abcd-123456abcdef";
const scope = "c".repeat(64);
const name = "agent-infra-preview-p2";
const run = { runId: "21", attempt: "2" };
const role = {
	image: "registry.example/platform-api@sha256:" + "a".repeat(64),
	assemblySha256: "b".repeat(64),
	configurationUid: uid,
};
const receipt = {
	schemaVersion: 1,
	slot: "p2",
	namespace: name,
	namespaceUid: uid,
	installationId: uid,
	clusterUid: uid,
	markerUid: uid,
	release: "agent-infra",
	revision: 2,
	source: "a".repeat(40),
	agentId: "claude-test",
	configurationRevision: 8,
	runtimeRevision: 7,
	imageDigest: "sha256:" + "a".repeat(64),
	scopeSha256: scope,
	validUntil: 5000,
	bindingSha256: previewCandidateSha256("binding"),
	archiveSha256: previewCandidateSha256("archive"),
	manifestSha256: previewCandidateSha256("manifest"),
	plan: run,
	installed: run,
	verified: run,
	scopeRelease: run,
	api: role,
	worker: role,
};
const marker = {
	metadata: {
		name: previewCandidateAdoptionMarker,
		namespace: name,
		uid,
		resourceVersion: "70",
	},
	data: Object.fromEntries(
		Object.entries({
			state: "deployed",
			namespaceUid: uid,
			revision: "2",
			[previewCandidateAdoptionReceiptKey]: JSON.stringify(receipt),
		}).map(([key, value]) => [key, Buffer.from(value).toString("base64")]),
	),
};

test("the writer closes registration and waits for the actual decision endpoint", () => {
	let submitted;
	let coordinator;
	let lostClose = true;
	let reads = 0;
	let waitingDecision = false;
	const writes = [];
	const writer = previewCandidateReleaseCoordinator(
		name,
		uid,
		(args) => {
			const [operation, kind, resource] = args;
			if (operation === "get" && kind === "secret")
				return JSON.stringify(marker);
			if (operation === "get") {
				assert.equal(resource, previewCandidateAdoptionCoordinator);
				if (
					waitingDecision &&
					coordinator?.data.open === "false" &&
					++reads === 4
				)
					delete coordinator.data["decision." + reader];
				return coordinator ? JSON.stringify(coordinator) : "";
			}
			assert.ok(operation === "replace" || operation === "create");
			if (operation === "replace")
				assert.equal(
					submitted.metadata.resourceVersion,
					coordinator.metadata.resourceVersion,
				);
			writes.push(submitted.data.open);
			const close =
				coordinator?.data.open === "true" && submitted.data.open === "false";
			coordinator = {
				...submitted,
				metadata: {
					...submitted.metadata,
					uid,
					resourceVersion: String(writes.length),
				},
			};
			if (close && lostClose) {
				lostClose = false;
				throw new Error("writer lost the CAS response");
			}
			return JSON.stringify(coordinator);
		},
		(value, run) => {
			submitted = value;
			return run("fixture.json");
		},
	);
	writer.open(receipt);
	assert.deepEqual(writes, ["false", "true"]);
	const decision = "decision." + reader;
	coordinator.data[decision] = uid + "." + "f".repeat(64);
	waitingDecision = true;
	writer.close(marker);
	assert.deepEqual(writes, ["false", "true", "false"]);
	assert.equal(coordinator.data[decision], undefined);
	assert.throws(
		() => writer.open(receipt),
		/PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE/u,
	);
});

test("an active decision survives a permanently unknown endpoint and prevents retirement", () => {
	const source = JSON.parse(
		Buffer.from(
			marker.data[previewCandidateAdoptionReceiptKey],
			"base64",
		).toString("utf8"),
	);
	assert.equal(source.runtimeRevision, 7);
	assert.equal(source.configurationRevision, 8);
	assert.throws(() =>
		previewCandidateReleaseCoordinator(
			name,
			uid,
			(args) => {
				if (args[1] === "configmap") return "";
				return JSON.stringify(marker);
			},
			() => assert.fail("an unreadable coordinator cannot be replaced"),
		).close(marker),
	);
});
