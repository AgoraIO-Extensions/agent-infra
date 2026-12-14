import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { PreviewCandidateDecisionResponseV1Schema } from "@agent-infra/contracts/runtime";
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
import {
	type KubernetesObject,
	KubernetesObjectApi,
	V1OwnerReference,
} from "@kubernetes/client-node";
import { expect, it } from "vitest";
import type { WorkerKubernetesClientV1 } from "./kubernetes-client.js";
import {
	createPreviewCandidateDecisionApp,
	createWorkerPreviewCandidateAdoptionV1,
} from "./preview-candidate-adoption.js";

// The ACK writer is a Node TypeScript entry, outside the Worker's tsc package.
const writerModule = fileURLToPath(
	new URL("../../../deploy/ack/preview-candidate-adoption.ts", import.meta.url),
);
const { previewCandidateReleaseCoordinator } = (await import(writerModule)) as {
	previewCandidateReleaseCoordinator: (
		namespace: string,
		uid: string,
		kube: (args: string[]) => string,
		withFile: (value: unknown, write: (path: string) => string) => string,
	) => { close(marker: unknown): void };
};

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
		metadata: {
			name: role,
			namespace,
			uid: role === "platform-worker" ? uid : other,
		},
		spec: {
			volumes: [{ name: "bound", secret: { secretName: name } }],
			containers: [
				{
					name: role,
					image: "registry.example/" + role + "@" + image,
					volumeMounts: [
						{
							name: "bound",
							mountPath:
								role === "platform-worker"
									? "/var/run/agent-infra/deployment"
									: "/app/deployment",
						},
					],
				},
			],
		},
		status: { conditions: [{ type: "Ready", status: "True" }] },
	});
	const role = (name: "platform-api" | "platform-worker") => {
		const { configurationSecret: _, ...assembly } =
			previewCandidateRoleAssemblyV1(pod(name), name);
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
				namespaceUid: uid,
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
	let coordinatorReads = 0;
	const assumptions = {
		roleMismatch: false,
		markerMoved: false,
		stale: false,
		time: now,
		expireAtLastRead: false,
		lostReplace: false,
		notReady: false,
	};
	const client: WorkerKubernetesClientV1 = {
		namespace,
		async read<T extends KubernetesObject>(kind: string, name: string) {
			if (name === previewCandidateAdoptionCoordinator) {
				coordinatorReads++;
				if (coordinatorReads === 2 && assumptions.expireAtLastRead)
					assumptions.time = 10001;
				// Run the Kubernetes client's actual response deserializer without a live cluster.
				const processResponse = Reflect.get(
					KubernetesObjectApi.prototype,
					"processResponse",
				);
				const model = await processResponse({
					httpStatusCode: 200,
					headers: { "content-type": "application/json" },
					body: { text: async () => JSON.stringify(map) },
				});
				expect(model.metadata.ownerReferences[0]).toBeInstanceOf(
					V1OwnerReference,
				);
				return model as T;
			}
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
			return [
				selected,
				...(role === "platform-worker" && assumptions.notReady
					? [
							{
								...pod(role),
								status: { conditions: [{ type: "Ready", status: "False" }] },
							},
						]
					: []),
			] as unknown as T[];
		},
		async replace<T extends KubernetesObject>(object: T) {
			if (object.metadata?.resourceVersion !== map.metadata.resourceVersion)
				throw new Error("conflict");
			const next = structuredClone(object) as unknown as typeof map;
			next.metadata.resourceVersion = String(
				Number(map.metadata.resourceVersion) + 1,
			);
			map = next;
			if (assumptions.lostReplace) {
				assumptions.lostReplace = false;
				throw new Error("response lost after replace");
			}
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
		replacement: assemble(uid),
		assumptions,
		get decisions() {
			return Object.keys(map.data).filter((key) => key.startsWith("decision."));
		},
		close() {
			map.data.open = "false";
		},
		retire() {
			let proposed: typeof map;
			const writer = previewCandidateReleaseCoordinator(
				namespace,
				uid,
				([method, kind]) => {
					if (method === "get")
						return JSON.stringify(kind === "secret" ? marker : map);
					expect(method).toBe("replace");
					expect(proposed.metadata.resourceVersion).toBe(
						map.metadata.resourceVersion,
					);
					map = {
						...proposed,
						metadata: {
							...proposed.metadata,
							resourceVersion: String(Number(map.metadata.resourceVersion) + 1),
						},
					};
					return JSON.stringify(map);
				},
				(value, write) => {
					proposed = value as typeof map;
					return write("fixture");
				},
			);
			writer.close(marker);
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
		issuedAt: now,
		operation: "turn.submit",
	};
	const call = (
		action: "acquire" | "release",
		token?: string,
		use = app,
		authorization = credential,
	) =>
		use.fetch(
			new Request(
				"http://worker/internal/worker/v1/preview-candidate-decision",
				{
					method: "POST",
					body: JSON.stringify({
						action,
						...context,
						...(token ? { token } : {}),
					}),
					headers: { authorization: "Bearer " + authorization },
				},
			),
		);
	expect((await call("acquire", undefined, app, "wrong")).status).toBe(403);
	expect(f.decisions).toHaveLength(0);
	const acquired = await call("acquire");
	expect(acquired.status).toBe(200);
	const { token, receipt } = PreviewCandidateDecisionResponseV1Schema.parse(
		await acquired.json(),
	);
	expect(receipt).toEqual(f.receipt);
	expect((await call("acquire")).status).toBe(503);
	expect((await call("acquire", undefined, replacement)).status).toBe(503);
	f.close();
	expect((await call("release", token, replacement)).status).toBe(503);
	expect(f.decisions).toHaveLength(1);
	expect((await call("release", uid)).status).toBe(503);
	f.assumptions.lostReplace = true;
	expect((await call("release", token)).status).toBe(204);
	expect((await call("release", token)).status).toBe(204);
	expect(f.decisions).toHaveLength(0);
	expect((await call("acquire")).status).toBe(503);
});

it.each([
	"roleMismatch",
	"markerMoved",
	"stale",
	"notReady",
	"expireAtLastRead",
] as const)(
	"denies and settles preflight when %s is observed",
	async (drift) => {
		const f = fixture();
		f.assumptions[drift] = true;
		const owner = f.adoption.localOwner("execution.renew");
		await expect(f.adoption.acquire(owner)).rejects.toThrow();
		expect(f.decisions).toHaveLength(0);
	},
);

it("accepts readback only for the original CAS after a lost response", async () => {
	const f = fixture();
	const owner = f.adoption.localOwner("execution.renew");
	f.assumptions.lostReplace = true;
	await expect(f.adoption.acquire(owner)).resolves.toMatchObject({
		receipt: f.receipt,
	});
	await expect(f.replacement.acquire(owner)).rejects.toThrow();
	expect(f.decisions).toHaveLength(1);
	await f.adoption.release(owner);
	expect(f.decisions).toHaveLength(0);
});

it("blocks the deployment writer until the actual original Worker decision is terminal", async () => {
	const f = fixture();
	const owner = f.adoption.localOwner("execution.renew");
	await f.adoption.acquire(owner);
	expect(() => f.retire()).toThrow("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
	await expect(f.replacement.release(owner)).rejects.toThrow();
	await expect(
		f.adoption.acquire(f.adoption.localOwner("turn.submit")),
	).rejects.toThrow();
	expect(f.decisions).toHaveLength(1);
	await f.adoption.release(owner);
	expect(() => f.retire()).not.toThrow();
	expect(f.decisions).toHaveLength(0);
});
