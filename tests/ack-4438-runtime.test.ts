import assert from "node:assert/strict";
import test from "node:test";
import {
	declaredObjects,
	sha256,
} from "../deploy/ack/external-service-acceptance/objects.ts";
import { receiverRuntime } from "../deploy/ack/external-service-acceptance/runtime.ts";

const sourceSha = "a".repeat(40);
const prefix = "registry.example.test/protected";
const digest = "sha256:" + "b".repeat(64);
const repository = { full_name: "AgoraIO-Extensions/agent-infra" };
const name = "ack-4438-receiver";
const publication = ".github/workflows/publish-images.yml";
const mirror = ".github/workflows/mirror-images.yml";

function fixture() {
	const binding = {
		sourceSha,
		digest,
		publicationRun: "3",
		publicationAttempt: "1",
		mirrorRun: "4",
		mirrorAttempt: "2",
	};
	const env = {
		ACK_4438_RUNTIME: JSON.stringify(binding),
		ACK_4438_RUNTIME_PREFIX: prefix,
	};
	const run = {
		head_branch: "main",
		status: "completed",
		conclusion: "success",
		event: "workflow_dispatch",
		repository,
		head_repository: repository,
	};
	const results: Record<string, unknown> = {
		"actions/workflows/publish-images.yml": { path: publication, id: 11 },
		"actions/workflows/mirror-images.yml": { path: mirror, id: 12 },
		"actions/runs/3/attempts/1": {
			...run,
			id: 3,
			run_attempt: 1,
			path: publication,
			workflow_id: 11,
			display_title: `workflow_dispatch | publish-images | main | ${sourceSha}`,
		},
		"actions/runs/4/attempts/2": {
			...run,
			id: 4,
			run_attempt: 2,
			path: mirror,
			workflow_id: 12,
			display_title: "workflow_dispatch | mirror-images | main | 3 | 1",
		},
		[`compare/${sourceSha}...${sourceSha}?per_page=1`]: { status: "identical" },
	};
	const indexDigest = "sha256:" + "c".repeat(64);
	const rows = [
		"agent-runtime-host",
		"agent-runtime-codex",
		"agent-runtime-claude",
		"agent-runtime-opencode",
		"agent-runtime-pi",
		"custom-agent-base",
		"agents-anywhere-adapter",
		name,
	]
		.map((entry) =>
			JSON.stringify({
				commitSha: sourceSha,
				reference: `ghcr.io/agoraio-extensions/agent-infra/${entry}:release-${sourceSha}`,
				indexDigest,
				digest: indexDigest,
				platformDigests: { "linux/amd64": digest },
			}),
		)
		.join("\n");
	const receipt = {
		schemaVersion: 1,
		status: "passed",
		sourceSha,
		receiverRuntime: {
			publication: { run: "3", attempt: "1" },
			prefixSha256: sha256(prefix),
			platform: "linux/amd64",
		},
		images: [{ name, status: "copied", digest }],
	};
	const reader = {
		json: (path: string) => results[path],
		read: (id: number, artifact: string, member: string) =>
			id === 3 &&
			artifact === `published-indexes-${sourceSha}-1` &&
			member === "published-indexes.jsonl"
				? rows
				: id === 4 &&
						artifact === "mirror-receipt-2" &&
						member === "mirror-receipt.json"
					? JSON.stringify(receipt)
					: undefined,
	};
	return { env, reader, receipt, results };
}

test("the two receiver Deployment declarations use the same verified architecture digest", () => {
	const { env, reader } = fixture();
	const runtime = receiverRuntime(env, sourceSha, reader);
	assert.equal(
		runtime.publicImage,
		`ghcr.io/agoraio-extensions/agent-infra/${name}@${digest}`,
	);
	const before = declaredObjects();
	const after = declaredObjects(undefined, runtime.image);
	assert.notEqual(before.declarationDigest, after.declarationDigest);
	const fields = after.objects.filter(({ kind }) => kind === "Deployment");
	assert.equal(fields.length, 2);
	for (const field of fields)
		assert.match(JSON.stringify(field), new RegExp(runtime.image));
	assert.deepEqual(
		after.objects.filter(({ kind }) => kind !== "Deployment"),
		before.objects.filter(({ kind }) => kind !== "Deployment"),
	);
});

test("missing, wrong-platform, mismatched and unsynced receiver receipts fail closed", () => {
	const rejects = (
		mutate: (state: ReturnType<typeof fixture>) => void,
		result: string,
	) => {
		const state = fixture();
		mutate(state);
		assert.throws(
			() => receiverRuntime(state.env, sourceSha, state.reader),
			new RegExp(result),
		);
	};
	rejects(({ receipt }) => {
		receipt.receiverRuntime.platform = "linux/arm64";
	}, "MIRROR_MISMATCH");
	rejects(({ receipt }) => {
		receipt.images[0].digest = "sha256:" + "d".repeat(64);
	}, "MIRROR_MISMATCH");
	rejects(({ receipt }) => {
		receipt.images[0].status = "failed";
	}, "MIRROR_MISMATCH");
	rejects(({ receipt }) => {
		receipt.receiverRuntime.publication.attempt = "2";
	}, "MIRROR_MISMATCH");
	rejects(({ env }) => {
		env.ACK_4438_RUNTIME_PREFIX = prefix + "/other";
	}, "MIRROR_MISMATCH");
	rejects(({ reader }) => {
		reader.read = () => undefined;
	}, "PUBLICATION_MISSING");
	rejects(
		({ reader }) => {
			reader.read = () => {
				throw new Error("timeout " + prefix);
			};
		},
		/^Error: ACK_4438_RUNTIME_RECEIPT_UNVERIFIED$/u.source,
	);
});
