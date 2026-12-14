import assert from "node:assert/strict";
import test from "node:test";
import {
	previewCandidateReleaseCoordinator,
	readPendingPreviewCandidateAdoption,
	verifyPreviewCandidatePlanScope,
	verifyPreviewCandidateRecordProtection,
} from "../deploy/ack/preview-candidate-adoption.ts";
import {
	candidateMarker,
	candidateOperations,
} from "../deploy/ack/preview-input-guards.ts";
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

test("candidate policies accept server-defaulted selectors and refuse any selector that narrows protection", () => {
	const rules = {
		"candidate-marker": candidateMarker({ slot: "p2" }),
		"candidate-operations": candidateOperations({ slot: "p2" }),
	};
	let namespaceSelector = {};
	const read = ([, kind, target]) => {
		const apiVersion = "admissionregistration.k8s.io/v1";
		const metadata = { name: target, generation: 1 };
		const rule = rules[target.slice(name.length + 1)];
		return JSON.stringify(
			kind === "validatingadmissionpolicy"
				? {
						apiVersion,
						metadata,
						status: {
							observedGeneration: 1,
							typeChecking: { expressionWarnings: [] },
						},
						spec: {
							failurePolicy: "Fail",
							...rule,
							matchConstraints: {
								...rule.matchConstraints,
								namespaceSelector,
								objectSelector: {},
							},
						},
					}
				: {
						apiVersion,
						metadata,
						spec: { policyName: target, validationActions: ["Deny"] },
					},
		);
	};
	verifyPreviewCandidateRecordProtection("p2", name, read);
	namespaceSelector = { matchLabels: { unrelated: "value" } };
	assert.throws(
		() => verifyPreviewCandidateRecordProtection("p2", name, read),
		/PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE/u,
	);
});

test("a pending plan requires the same current trusted Scope before any recovery stage", () => {
	const scopePayload = JSON.stringify({ allowed: ["original"] });
	const candidate = {
		claudePaseo: { namespaceUid: uid, installationId: uid },
		source: receipt.source,
		validUntil: 5000,
	};
	const plan = {
		...receipt,
		scopeSha256: previewCandidateSha256(scopePayload),
	};
	verifyPreviewCandidatePlanScope(
		plan,
		{ scope: candidate, scopePayload },
		4999,
	);
	for (const [current, raw, instant] of [
		[candidate, scopePayload, 5000],
		[candidate, JSON.stringify({ allowed: ["changed"] }), 4999],
		[
			{
				...candidate,
				claudePaseo: { ...candidate.claudePaseo, namespaceUid: reader },
			},
			scopePayload,
			4999,
		],
	])
		assert.throws(
			() =>
				verifyPreviewCandidatePlanScope(
					plan,
					{ scope: current, scopePayload: raw },
					instant,
				),
			/PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE/u,
		);
});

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

for (const closeBeforeOpen of [false, true])
	test(
		"a genuinely new receipt has its own durable gate (close first: " +
			closeBeforeOpen +
			")",
		() => {
			const current = structuredClone(marker);
			let coordinator;
			let payload;
			const write = (value, apply) => {
				payload = value;
				return apply("private-fixture.json");
			};
			const kube = ([verb, kind]) => {
				if (verb === "get" && kind === "secret") return JSON.stringify(current);
				if (verb === "get" && kind === "configmap")
					return coordinator ? JSON.stringify(coordinator) : "";
				if (verb === "replace")
					assert.equal(
						payload.metadata.resourceVersion,
						coordinator.metadata.resourceVersion,
					);
				if (verb === "create") assert.equal(coordinator, undefined);
				const resourceVersion = String(
					Number(coordinator?.metadata.resourceVersion ?? 0) + 1,
				);
				coordinator = {
					...payload,
					metadata: { ...payload.metadata, uid, resourceVersion },
				};
				return JSON.stringify(coordinator);
			};
			const writer = previewCandidateReleaseCoordinator(name, uid, kube, write);
			writer.open(receipt);
			writer.close(current);
			assert.throws(
				() => writer.open(receipt),
				/PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE/u,
			);
			assert.equal(
				readPendingPreviewCandidateAdoption(name, uid, kube, true),
				undefined,
			);

			current.metadata.resourceVersion = "70";
			writer.close(current);
			assert.equal(
				readPendingPreviewCandidateAdoption(name, uid, kube, true),
				undefined,
			);
			assert.throws(
				() => writer.open(receipt),
				/PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE/u,
			);

			const next = {
				...receipt,
				scopeSha256: "f".repeat(64),
				revision: 3,
				installed: { runId: "22", attempt: "1" },
			};
			current.metadata.resourceVersion = "71";
			current.data.revision = Buffer.from("3").toString("base64");
			current.data[previewCandidateAdoptionReceiptKey] = Buffer.from(
				JSON.stringify(next),
			).toString("base64");

			assert.deepEqual(
				readPendingPreviewCandidateAdoption(name, uid, kube)?.receipt,
				next,
			);
			if (!closeBeforeOpen) {
				writer.open(next);
				assert.equal(coordinator.data.open, "true");
				assert.equal(
					readPendingPreviewCandidateAdoption(name, uid, kube),
					undefined,
				);
				assert.deepEqual(
					readPendingPreviewCandidateAdoption(name, uid, kube, true)?.receipt,
					next,
				);
			}
			writer.close(current);
			assert.equal(coordinator.data.open, "false");
			assert.equal(coordinator.data.retired, "true");
			assert.equal(
				JSON.parse(coordinator.data.gate).scopeSha256,
				next.scopeSha256,
			);
			assert.equal(
				readPendingPreviewCandidateAdoption(name, uid, kube, true),
				undefined,
			);
			// The marker CAS was interrupted and retried. B stays retired.
			current.metadata.resourceVersion = "72";
			writer.close(current);
			assert.throws(
				() => writer.open(next),
				/PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE/u,
			);
		},
	);

test("a writer requires persistent retirement before departing an unopened receipt", () => {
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
			() => {
				throw new Error("coordinator write did not persist");
			},
		).close(marker),
	);
});
