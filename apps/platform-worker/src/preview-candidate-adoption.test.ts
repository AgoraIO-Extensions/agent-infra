import { gzipSync } from "node:zlib";
import {
	type ClaudePaseoCandidateBindingV1,
	claudePaseoScopeIdentityV1,
	type PreviewCandidateAdoptionReceiptV1,
	previewCandidateAdoptionCoordinator,
	previewCandidateAdoptionMarker,
	previewCandidateAdoptionReceiptKey,
	previewCandidateReceiptDigest,
	previewCandidateRoleAssemblyV1,
	previewCandidateSha256,
	writePreviewCandidateDecisionsV1,
} from "@agent-infra/model-catalog";
import type { KubernetesObject } from "@kubernetes/client-node";
import { expect, it } from "vitest";
import type { WorkerKubernetesClientV1 } from "./kubernetes-client.js";
import {
	createPreviewCandidateDecisionApp,
	createWorkerPreviewCandidateAdoptionV1,
} from "./preview-candidate-adoption.js";

const uid = "12345678-abcd-1234-abcd-123456abcdef";
const other = "aaaaaaaa-abcd-1234-abcd-123456abcdef";
const namespace = "agent-infra-preview-p2";
const now = 2000;
const image = "sha256:" + "b".repeat(64);
const wire = { runId: "101", attempt: "2" };
const binding = {
	schemaVersion: 1,
	target: {
		slot: "p2",
		namespaceUid: uid,
		clusterUid: uid,
		installationId: uid,
		agentId: "named-claude",
		configurationRevision: 8,
		templateId: "claude",
		transport: "paseo-sdk-pod",
		imageDigest: image,
		browserDeclarationSha256: "c".repeat(64),
	},
	scope: {
		schemaVersion: 1,
		namespace,
		source: "a".repeat(40),
		releaseRun: 101,
		attempt: 2,
		validUntil: 10000,
		userIds: ["tester"],
	},
	imageRepository: "registry.example/agent-runtime-claude",
} as ClaudePaseoCandidateBindingV1;

function fixture() {
	const identity = claudePaseoScopeIdentityV1(binding);
	const name = "candidate-bindings";
	const bindingFile = Buffer.from("bound trusted fixture");
	const config = {
		apiVersion: "v1",
		kind: "Secret",
		immutable: true,
		metadata: { name, namespace, uid, resourceVersion: "15" },
		data: {
			"claude-paseo-candidate-binding.json": bindingFile.toString("base64"),
		},
	};
	const pod = (role: "platform-api" | "platform-worker") => ({
		metadata: { name: role, namespace },
		spec: {
			volumes: [{ name: "bound", secret: { secretName: name } }],
			containers: [
				{
					name: role,
					image: "registry.example/" + role + "@" + image,
					volumeMounts: [{ name: "bound", mountPath: "/app/deployment" }],
				},
			],
		},
		status: { conditions: [{ type: "Ready", status: "True" }] },
	});
	const role = (name: "platform-api" | "platform-worker") => {
		const { mounts: _, ...assembly } = previewCandidateRoleAssemblyV1(
			pod(name),
			name,
		);
		return { ...assembly, configurationUid: uid };
	};
	const receipt: PreviewCandidateAdoptionReceiptV1 = {
		schemaVersion: 1,
		slot: "p2",
		namespace,
		namespaceUid: uid,
		installationId: uid,
		clusterUid: uid,
		markerUid: uid,
		release: "agent-infra",
		revision: 3,
		source: binding.scope.source,
		agentId: binding.target.agentId,
		configurationRevision: 8,
		runtimeRevision: 7,
		imageDigest: image,
		scopeSha256: identity.sha256,
		validUntil: identity.validUntil,
		bindingSha256: previewCandidateSha256(bindingFile),
		archiveSha256: previewCandidateSha256("verified archive"),
		manifestSha256: previewCandidateSha256("live manifest"),
		plan: wire,
		installed: wire,
		verified: wire,
		scopeRelease: wire,
		api: role("platform-api"),
		worker: role("platform-worker"),
	};
	const rawRelease = {
		metadata: { name: "sh.helm.release.v1.agent-infra.v3", namespace },
		data: {
			release: Buffer.from(
				gzipSync(
					JSON.stringify({
						name: "agent-infra",
						namespace,
						version: 3,
						info: { status: "deployed" },
						manifest: "live manifest",
						config: {
							previewSlot: { ...wire, slot: "p2", sourceSha: receipt.source },
							deploymentPreflightResults: "verified archive",
						},
					}),
				).toString("base64"),
			).toString("base64"),
		},
	};
	const marker = {
		metadata: {
			name: previewCandidateAdoptionMarker,
			namespace,
			uid,
			resourceVersion: "13",
		},
		data: Object.fromEntries(
			Object.entries({
				state: "deployed",
				revision: "3",
				sourceSha: receipt.source,
				runId: wire.runId,
				attempt: wire.attempt,
				[previewCandidateAdoptionReceiptKey]: JSON.stringify(receipt),
			}).map(([key, value]) => [key, Buffer.from(value).toString("base64")]),
		),
	};
	let map = {
		apiVersion: "v1",
		kind: "ConfigMap",
		metadata: {
			name: previewCandidateAdoptionCoordinator,
			namespace,
			uid,
			resourceVersion: "21",
			ownerReferences: [
				{ apiVersion: "v1", kind: "Namespace", name: namespace, uid },
			],
		},
		data: writePreviewCandidateDecisionsV1({
			open: true,
			decisions: {},
			gate: {
				namespaceUid: uid,
				installationId: uid,
				markerUid: uid,
				markerVersion: "13",
				receiptSha256: previewCandidateReceiptDigest(receipt),
				scopeSha256: identity.sha256,
			},
		}),
	};
	let markerReads = 0;
	const assumptions = {
		roleMismatch: false,
		markerMoved: false,
		stale: false,
		time: now,
	};
	const client: WorkerKubernetesClientV1 = {
		namespace,
		async read<T extends KubernetesObject>(kind: string, name: string) {
			if (name === previewCandidateAdoptionCoordinator)
				return structuredClone(map) as unknown as T;
			if (name === previewCandidateAdoptionMarker) {
				markerReads++;
				const copy = structuredClone(marker);
				if (markerReads === 2 && assumptions.markerMoved)
					copy.metadata.resourceVersion = "14";
				return copy as unknown as T;
			}
			if (kind === "Secret") return structuredClone(config) as unknown as T;
			throw new Error("unexpected read");
		},
		async list<T extends KubernetesObject>(kind: string, selector: string) {
			if (kind === "Secret")
				return [structuredClone(rawRelease)] as unknown as T[];
			const role = selector.endsWith("platform-api")
				? "platform-api"
				: "platform-worker";
			const selected = pod(role);
			if (role === "platform-api" && assumptions.roleMismatch)
				selected.spec.containers[0]!.image += "0";
			return [selected] as unknown as T[];
		},
		async replace<T extends KubernetesObject>(object: T) {
			if (object.metadata?.resourceVersion !== map.metadata.resourceVersion)
				throw new Error("conflict");
			const next = structuredClone(object) as unknown as typeof map;
			next.metadata.resourceVersion = String(
				Number(map.metadata.resourceVersion) + 1,
			);
			map = next;
			return structuredClone(next) as unknown as T;
		},
		async create() {
			throw new Error("unexpected create");
		},
		async delete() {
			throw new Error("unexpected delete");
		},
	};
	const assemble = (instance: string) =>
		createWorkerPreviewCandidateAdoptionV1({
			client,
			binding,
			bindingSha256: receipt.bindingSha256,
			instance,
			readCurrent: async () => ({
				configurationRevision: assumptions.stale ? 9 : 8,
				runtimeRevision: 7,
			}),
			now: () => assumptions.time,
		});
	return {
		receipt,
		adoption: assemble(uid),
		replacement: assemble(other),
		assumptions,
		get decisions() {
			return Object.keys(map.data).filter((key) => key.startsWith("decision."));
		},
		close() {
			map.data.open = "false";
		},
	};
}

it("correlates API acquisition and its terminal confirmation to the same Worker process", async () => {
	const f = fixture();
	const credential = "c".repeat(64);
	const app = createPreviewCandidateDecisionApp(f.adoption, credential);
	const replacement = createPreviewCandidateDecisionApp(
		f.replacement,
		credential,
	);
	const context = {
		process: uid,
		instance: other,
		decision: uid,
		operation: "turn.submit",
	};
	const call = (action: "acquire" | "release", token = credential, use = app) =>
		use.fetch(
			new Request(
				"http://worker/internal/worker/v1/preview-candidate-decision",
				{
					method: "POST",
					body: JSON.stringify({ action, ...context }),
					headers: { authorization: "Bearer " + token },
				},
			),
		);
	expect((await call("acquire", "wrong")).status).toBe(403);
	expect(f.decisions).toHaveLength(0);
	const acquired = await call("acquire");
	expect(acquired.status).toBe(200);
	expect(await acquired.json()).toEqual({ decision: uid, receipt: f.receipt });
	f.close();
	expect((await call("release", credential, replacement)).status).toBe(503);
	expect(f.decisions).toHaveLength(1);
	expect((await call("release")).status).toBe(204);
	expect(f.decisions).toHaveLength(0);
	expect((await call("acquire")).status).toBe(503);
});

it.each(["roleMismatch", "markerMoved", "stale"] as const)(
	"denies and settles preflight when %s is observed",
	async (drift) => {
		const f = fixture();
		f.assumptions[drift] = true;
		const owner = f.adoption.localOwner("execution.renew");
		await expect(f.adoption.acquire(owner)).rejects.toThrow();
		expect(f.decisions).toHaveLength(0);
	},
);
