import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fencePreviewNamespace } from "../deploy/ack/preview-namespace-fence.ts";
import { admitPreviewRecovery } from "../deploy/ack/preview-recovery.ts";
import { previewRecoveryBinding } from "../deploy/ack/preview-recovery-input.ts";

const encode = (value) => Buffer.from(value).toString("base64");
const namespace = "agent-infra-preview-p2";
const namespaceUid = "946c00ab-58c0-4dd0-aeb9-7b39b38f07e2";
const markerUid = "9da900ab-c990-4d33-8ff1-5e831ccff832";
const clusterUid = "93daf088-10ec-4c2c-a88a-f8a9722514cb";
const installationId = "d1270b0d-70d8-4db2-a855-a10a281a18a5";
const repository = "AgoraIO-Extensions/agent-infra";
const principal =
	"github:repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:preview";
const plan = `ValidatingAdmissionPolicy.admissionregistration.k8s.io ${namespace}-agent-workload-eci`;
const mark = "preview-slot-status";
const metadata = {
	name: namespace,
	uid: namespaceUid,
	resourceVersion: "999",
	labels: {
		"agent-infra.agora.io/environment": "p2",
		"agent-infra.agora.io/bootstrap-id": installationId,
		"agent-infra.agora.io/preview-status": "ready",
	},
};
const markerPath = `/api/v1/namespaces/${namespace}/secrets/${mark}`;

function fixture(t) {
	const inputs = {
		command: "deploy",
		slot: "p2",
		branch: "main",
		source_sha: "a".repeat(40),
		recovery_target: `${namespaceUid}/${markerUid}/123`,
	};
	const laneRoot = mkdtempSync(join(tmpdir(), "preview-recovery-"));
	t.after(() => rmSync(laneRoot, { recursive: true, force: true }));
	const laneDir = join(laneRoot, "environments/p2");
	const materials = join(laneRoot, ".secrets/p2/material");
	mkdirSync(laneDir, { recursive: true });
	mkdirSync(materials, { recursive: true });
	writeFileSync(
		join(laneDir, "lane.json"),
		JSON.stringify({
			namespace,
			environment: "p2",
			release: "agent-infra",
			cluster: { kubeSystemUid: clusterUid },
			images: { pullSecret: "harbor-pull" },
		}),
	);
	const material = {
		schemaVersion: 1,
		namespace,
		environment: "p2",
		installationId,
	};
	const installationFile = join(materials, "installation.json");
	writeFileSync(installationFile, JSON.stringify(material));
	const event = join(laneRoot, "event.json");
	writeFileSync(event, JSON.stringify({ inputs }));
	const env = {
		GITHUB_REPOSITORY: repository,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/deploy-preview.yml@refs/heads/main`,
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_SHA: "e".repeat(40),
		GITHUB_RUN_ID: "996",
		GITHUB_RUN_ATTEMPT: "1",
		PREVIEW_PRIVATE_SHA: "b".repeat(40),
		GITHUB_EVENT_PATH: event,
	};
	const binding = previewRecoveryBinding(inputs, env.GITHUB_SHA);
	const currentNamespace = {
		apiVersion: "v1",
		kind: "Namespace",
		metadata: {
			...structuredClone(metadata),
			annotations: {
				"agent-infra.agora.io/p2-created-attempt": "900/1",
				"agent-infra.agora.io/p2-created-branch-sha256": binding.branchSha256,
			},
		},
	};
	const owners = [
		{ apiVersion: "v1", kind: "Namespace", name: namespace, uid: namespaceUid },
	];
	const marker = {
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		metadata: {
			name: mark,
			uid: markerUid,
			namespace,
			resourceVersion: "123",
			ownerReferences: owners,
		},
		data: Object.fromEntries(
			Object.entries({
				state: "changing",
				freshDestroy: "false",
				inventoryComplete: "true",
				slot: "p2",
				namespaceUid,
				runId: "981",
				attempt: "3",
				plannedObjects: plan,
			}).map(([key, value]) => [key, encode(value)]),
		),
	};
	const replies = new Map([
		[
			"/api/v1/namespaces/kube-system",
			{
				apiVersion: "v1",
				kind: "Namespace",
				metadata: { name: "kube-system", uid: clusterUid },
			},
		],
		[`/api/v1/namespaces/${namespace}`, currentNamespace],
		[markerPath, marker],
		[
			`/api/v1/namespaces/${namespace}/secrets`,
			{
				kind: "SecretList",
				metadata: { resourceVersion: "1000" },
				items: [
					marker,
					{
						type: "Opaque",
						immutable: true,
						metadata: {
							name: "preview-installation-material",
							namespace,
							uid: "4a9f5420-51ac-452f-99b8-f2e5d8450d4d",
							resourceVersion: "998",
							ownerReferences: owners,
							annotations: {
								"agent-infra.agora.io/namespace-uid": namespaceUid,
								"agent-infra.agora.io/bootstrap-id": installationId,
							},
						},
					},
				],
			},
		],
	]);
	const listKinds = {
		pods: "Pod",
		services: "Service",
		persistentvolumeclaims: "PersistentVolumeClaim",
		configmaps: "ConfigMap",
		serviceaccounts: "ServiceAccount",
		resourcequotas: "ResourceQuota",
		deployments: "Deployment",
		statefulsets: "StatefulSet",
		replicasets: "ReplicaSet",
		jobs: "Job",
		ingresses: "Ingress",
		networkpolicies: "NetworkPolicy",
		certificates: "Certificate",
	};
	const calls = [];
	const state = { username: principal };
	const kube = (args) => {
		calls.push(args);
		if (args[0] === "auth")
			return JSON.stringify({
				status: { userInfo: { username: state.username } },
			});
		if (args[1] === "--raw") {
			const path = args[2];
			const reply = replies.get(path);
			if (reply instanceof Error) throw reply;
			if (replies.has(path)) return JSON.stringify(reply);
			const kind = listKinds[path.split("/").at(-1)];
			if (kind)
				return JSON.stringify({
					kind: `${kind}List`,
					metadata: { resourceVersion: "1001" },
					items: [],
				});
		}
		if (args.includes("--ignore-not-found")) return "";
		throw new Error("Unexpected read");
	};
	const run = (verify = () => {}) =>
		admitPreviewRecovery({ id: "p2", laneRoot }, env, kube, verify);
	return {
		calls,
		run,
		replies,
		marker,
		env,
		binding,
		state,
		installationFile,
		material,
	};
}

test("recovery admits the original failed first install using read-only scope and the protected source", (t) => {
	const f = fixture(t);
	const original = structuredClone(f.marker);
	const receipt = f.run((writer, slot, source) => {
		assert.deepEqual(writer, { runId: "981", attempt: "3" });
		assert.equal(slot, "p2");
		assert.deepEqual(source, {
			branchSha256: f.binding.branchSha256,
			sourceSha: "a".repeat(40),
		});
	});
	assert.equal(receipt.executor, f.env.GITHUB_SHA);
	assert.equal(receipt.privateSha, f.env.PREVIEW_PRIVATE_SHA);
	assert.equal(receipt.namespaceUid, namespaceUid);
	assert.equal(receipt.markerUid, markerUid);
	assert.equal(receipt.resourceVersion, "123");
	assert.equal(receipt.runId, f.env.GITHUB_RUN_ID);
	assert.equal(receipt.attempt, f.env.GITHUB_RUN_ATTEMPT);
	assert.equal(receipt.installationId, installationId);
	assert(f.calls.every(([name]) => ["get", "auth"].includes(name)));
	assert(
		!f.calls.some((args) =>
			args.some((arg) => arg === "/api/v1/persistentvolumes"),
		),
	);
	assert.deepEqual(f.marker, original);
});

test("recovery recheck refuses a proven target after marker or occupancy drift", (t) => {
	const claims = `/api/v1/namespaces/${namespace}/persistentvolumeclaims`;
	for (const advance of [
		(f) => {
			f.marker.metadata.resourceVersion = "124";
		},
		(f) => {
			f.replies.set(claims, {
				kind: "PersistentVolumeClaimList",
				metadata: { resourceVersion: "33" },
				items: [{ metadata: { namespace, name: "pgdata" } }],
			});
		},
	]) {
		const f = fixture(t);
		assert.equal(f.run().markerUid, markerUid);
		advance(f);
		assert.throws(() => f.run(), /PREVIEW_RECOVERY_/u);
		assert(f.calls.every(([name]) => ["get", "auth"].includes(name)));
	}
});

test("the first normal fence writes once and reads back only the same namespace after a lost response", (t) => {
	for (const status of ["committed", "unknown", "conflict", "stale"]) {
		const f = fixture(t);
		const proof = f.run();
		const live = f.replies.get(`/api/v1/namespaces/${namespace}`);
		const calls = [];
		if (status === "stale") live.metadata.resourceVersion = "1000";
		const kube = (args) => {
			calls.push(args);
			assert.equal(args[2], namespace);
			if (args[0] === "get") return JSON.stringify(live);
			assert.equal(args[0], "patch");
			const operations = JSON.parse(args[5]);
			assert.deepEqual(operations.slice(0, 2), [
				{ op: "test", path: "/metadata/uid", value: namespaceUid },
				{
					op: "test",
					path: "/metadata/resourceVersion",
					value: proof.namespaceResourceVersion,
				},
			]);
			if (status === "committed") {
				live.metadata.resourceVersion = "1000";
				for (const { path, value } of operations.slice(2))
					live.metadata[path.split("/").at(-1)] = value;
			} else if (status === "conflict") {
				live.metadata.resourceVersion = "1001";
				live.metadata.annotations["agent-infra.agora.io/p2-bootstrap-attempt"] =
					"998/1";
			}
			throw new Error("Unknown response");
		};
		const hold = () =>
			fencePreviewNamespace(
				"hold",
				{
					slot: "p2",
					namespace,
					uid: namespaceUid,
					installationId,
					resourceVersion: proof.namespaceResourceVersion,
				},
				f.env,
				kube,
			);
		if (status === "committed") assert.doesNotThrow(hold);
		else if (status === "stale")
			assert.throws(hold, /PREVIEW_NAMESPACE_FENCE_FAILED/u);
		else assert.throws(hold, /PREVIEW_RECOVERY_FIRST_WRITE_UNKNOWN/u);
		assert.deepEqual(
			calls.map((args) => args[0]),
			status === "stale" ? ["get"] : ["get", "patch", "get"],
		);
	}
});

test("recovery refuses an occupied slot, stale target, foreign bindings and unreadable facts during read-only admission", (t) => {
	const secrets = `/api/v1/namespaces/${namespace}/secrets`;
	const claims = `/api/v1/namespaces/${namespace}/persistentvolumeclaims`;
	for (const alter of [
		(f) => {
			f.env.GITHUB_EVENT_NAME = "pull_request";
		},
		(f) => {
			f.env.PREVIEW_PRIVATE_SHA = "bad";
		},
		(f) => {
			f.state.username = "github:environment:production";
		},
		(f) => {
			writeFileSync(
				f.installationFile,
				JSON.stringify({ ...f.material, namespaceUid: clusterUid }),
			);
		},
		(f) => {
			f.marker.metadata.uid = clusterUid;
		},
		(f) => {
			f.marker.metadata.resourceVersion = "124";
		},
		(f) => {
			f.marker.data.previousDeployment = encode("{}");
		},
		(f) => {
			f.marker.data.revision = encode("1");
		},
		(f) => {
			f.marker.data.intent = encode("destroy");
		},
		(f) => {
			f.marker.data.runId = encode(f.env.GITHUB_RUN_ID);
		},
		(f) => {
			f.replies.get(`/api/v1/namespaces/${namespace}`).metadata.uid =
				clusterUid;
		},
		(f) => {
			f.replies.get(`/api/v1/namespaces/${namespace}`).metadata.annotations[
				"agent-infra.agora.io/p2-created-branch-sha256"
			] = "9".repeat(64);
		},
		(f) => {
			f.replies.get(secrets).items.push({
				type: "helm.sh/release.v1",
				metadata: { namespace, name: "sh.helm.release.v1.agent-infra.v1" },
			});
		},
		(f) => {
			f.replies.set(claims, new Error("forbidden"));
		},
		(f) => {
			f.replies.set(claims, {
				kind: "PersistentVolumeClaimList",
				metadata: { resourceVersion: "33" },
			});
		},
		(f) => {
			f.replies.set(claims, {
				kind: "PersistentVolumeClaimList",
				metadata: { resourceVersion: "33", continue: "next" },
				items: [],
			});
		},
		(f) => {
			f.replies.set(claims, {
				kind: "PersistentVolumeClaimList",
				metadata: { resourceVersion: "33" },
				items: [{ metadata: { namespace, name: "pgdata" } }],
			});
		},
	]) {
		const f = fixture(t);
		alter(f);
		assert.throws(() => f.run(), /PREVIEW_|forbidden/u);
		assert(f.calls.every(([name]) => ["get", "auth"].includes(name)));
	}
	const active = fixture(t);
	assert.throws(
		() =>
			active.run(() => {
				throw new Error("PREVIEW_RECOVERY_FAILED_WRITER_INVALID");
			}),
		/PREVIEW_/u,
	);
	assert(active.calls.every(([name]) => ["get", "auth"].includes(name)));
});
