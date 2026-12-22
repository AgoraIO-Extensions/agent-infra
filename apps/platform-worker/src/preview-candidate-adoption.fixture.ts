import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import {
	adoptTemplateValidationV2,
	type ClaudePaseoCandidateBindingV1,
	claudePaseoScopeIdentityV1,
	type PaseoStdioCandidateBindingV1,
	type PreviewCandidateAdoptionReceiptV1,
	paseoStdioCandidateBindingFile,
	paseoStdioCandidateIdentityV1,
	previewCandidateAdoptionCoordinator,
	previewCandidateAdoptionMarker,
	previewCandidateAdoptionReceiptKey,
	previewCandidateReceiptDigest,
	previewCandidateRoleAssemblyV1,
	previewCandidateSha256,
	readInstalledPaseoStdioCandidateV1,
	readPreviewCandidateDecisionsV1,
	writePreviewCandidateDecisionsV1,
} from "@agent-infra/model-catalog";
import type { PostgresConversationExecutionOptionsV1 } from "@agent-infra/platform-store";
import {
	type KubernetesObject,
	KubernetesObjectApi,
	V1OwnerReference,
} from "@kubernetes/client-node";
import { expect } from "vitest";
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

export const uid = "12345678-abcd-1234-abcd-123456abcdef";
export const other = "aaaaaaaa-abcd-1234-abcd-123456abcdef";
const namespace = "agent-infra-preview-p2";
export const now = 2000;
const fixtureImage = "sha256:" + "b".repeat(64);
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
		imageDigest: fixtureImage,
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

export async function previewCandidateAdoptionFixtureV1(
	input: {
		slot?: "p2" | "p3";
		agentId?: string;
		userId?: string;
		configurationRevision?: number;
		runtimeRevision?: number;
		validUntil?: number;
		time?: number;
		stdioProvider?: "codex" | "claude" | "pi" | "opencode";
		imageDigest?: string;
		capacityProfile?: Pick<
			PaseoStdioCandidateBindingV1["capacity"],
			"resourceProfileRef" | "resourceConfigurationHash"
		>;
	} = {},
) {
	const slot = input.slot ?? "p2";
	const namespace = `agent-infra-preview-${slot}`;
	const image = input.imageDigest ?? fixtureImage;
	const configurationRevision = input.configurationRevision ?? 8;
	const runtimeRevision = input.runtimeRevision ?? 7;
	const claude: ClaudePaseoCandidateBindingV1 = {
		...binding,
		...(input.stdioProvider === "claude" && {
			imageRepository: `registry.example/preview/${slot}/agent-runtime-claude`,
		}),
		target: {
			...binding.target,
			slot,
			imageDigest: image,
			agentId: input.agentId ?? binding.target.agentId,
			configurationRevision,
		},
		scope: {
			...binding.scope,
			namespace,
			userIds: input.userId ? [input.userId] : binding.scope.userIds,
			validUntil: input.validUntil ?? binding.scope.validUntil,
		},
	};
	const browserIdentity = claudePaseoScopeIdentityV1(claude);
	const provider = input.stdioProvider;
	const time = input.time ?? now;
	const target = {
		slot,
		namespaceUid: uid,
		clusterUid: uid,
		installationId: uid,
		agentId: claude.target.agentId,
		configurationRevision,
		runtimeRevision,
		installedRun: Number(wire.runId),
		installedAttempt: Number(wire.attempt),
		templateId: provider,
		provider,
		imageDigest: image,
		transport: "paseo-sdk-pod",
		sessionLayout: "session-sandbox",
		paseoVersion: "0.17.4",
		...(provider === "claude" && {
			browserScopeSha256: browserIdentity.sha256,
		}),
	};
	const context = {
		sourceCommit: claude.scope.source,
		clusterUid: uid,
		namespace,
		namespaceUid: uid,
		installationId: uid,
	};
	const evidence = {
		schemaVersion: 1,
		templateId: provider,
		driver: provider === "opencode" ? "acp" : provider,
		sourceCommit: context.sourceCommit,
		imageDigest: image,
		executionId: "verified-execution",
		modelId: "verified-model",
		configurationRevision: "template-1",
		validatedAt: time - 1_000,
	};
	const preflight = Buffer.from(
		JSON.stringify({
			...evidence,
			schemaVersion: 4,
			scope: "isolated-template-real-model",
			transportEvidence: "original-driver-session",
			stdioRelaySha256: "a".repeat(64),
			provider,
			transport: target.transport,
			sessionLayout: target.sessionLayout,
			paseoVersion: target.paseoVersion,
			validationTarget: context,
			terminalStatus: "completed",
			modelFactSource: "protected-driver-journal",
			modelOperationCount: 1,
		}),
	);
	const stdioWire = provider && {
		schemaVersion: 1,
		target,
		scope: claude.scope,
		imageRepository: `registry.example/preview/${slot}/agent-runtime-${provider}`,
		validation: adoptTemplateValidationV2({
			candidate: {
				...evidence,
				validUntil: time + 1000,
				status: "passed",
				evidenceKind: "real-runtime-model",
			},
			context,
			adoptedAt: time,
			candidateFileSha256: "a".repeat(64),
			preflightFileSha256: previewCandidateSha256(preflight),
		}),
		preflight: preflight.toString("base64"),
		capacity: {
			schemaVersion: 1,
			imageDigest: image,
			maximumConcurrentExecutions: 1,
			resourceProfileRef: "session",
			resourceConfigurationHash: "d".repeat(64),
			conformanceEvidenceHash: "e".repeat(64),
			...input.capacityProfile,
		},
	};
	const bindingFile = Buffer.from(
		stdioWire ? JSON.stringify(stdioWire) : "bound trusted fixture",
	);
	const readRole = async () => {
		if (!stdioWire) return undefined;
		const directory = await mkdtemp(join(tmpdir(), "paseo-stdio-role-"));
		try {
			await writeFile(
				join(directory, paseoStdioCandidateBindingFile),
				bindingFile,
			);
			const role = await readInstalledPaseoStdioCandidateV1(
				pathToFileURL(directory + "/"),
				provider === "claude" ? claude : undefined,
				target,
			);
			if (!role) throw new Error("Missing synthetic role binding");
			return role;
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	};
	const projected = await readRole();
	const stdio = projected?.binding;
	const configured = stdio ?? claude;
	const identity = stdio
		? paseoStdioCandidateIdentityV1(stdio)
		: browserIdentity;
	const name = "candidate-bindings";
	const config = {
		apiVersion: "v1",
		kind: "Secret",
		immutable: true,
		metadata: { name, namespace, uid, resourceVersion: "15" },
		data: {
			[stdio
				? paseoStdioCandidateBindingFile
				: "claude-paseo-candidate-binding.json"]:
				bindingFile.toString("base64"),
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
		slot,
		namespace,
		namespaceUid: uid,
		installationId: uid,
		clusterUid: uid,
		markerUid: uid,
		release: "agent-infra",
		revision: 3,
		source: binding.scope.source,
		agentId: configured.target.agentId,
		configurationRevision,
		runtimeRevision,
		imageDigest: image,
		scopeSha256: identity.sha256,
		validUntil: identity.validUntil,
		bindingSha256:
			projected?.bindingSha256 ?? previewCandidateSha256(bindingFile),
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
							previewSlot: { ...wire, slot, sourceSha: receipt.source },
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
		time: input.time ?? now,
		expireAtLastRead: false,
		lostReplace: false,
		conflictsBeforeWrite: 0,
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
			if (assumptions.conflictsBeforeWrite > 0) {
				assumptions.conflictsBeforeWrite--;
				throw new Error("conflict before replace");
			}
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
			binding: configured,
			bindingSha256: receipt.bindingSha256,
			instance,
			readCurrent: async () => ({
				configurationRevision:
					configurationRevision + (assumptions.stale ? 1 : 0),
				runtimeRevision,
			}),
			now: () => assumptions.time,
		});
	const adoption = assemble(uid);
	return {
		stdio,
		bindingFile,
		claude,
		receipt,
		adoption,
		async apiAdmission(beforeRelease?: () => Promise<void>) {
			const apiModule = fileURLToPath(
				new URL(
					"../../platform-api/src/preview-candidate-adoption.ts",
					import.meta.url,
				),
			);
			const { createApiPreviewCandidateAdmissionV1 } = (await import(
				apiModule
			)) as {
				createApiPreviewCandidateAdmissionV1(input: {
					binding: ClaudePaseoCandidateBindingV1 | PaseoStdioCandidateBindingV1;
					bindingSha256: string;
					instance: string;
					origin: string;
					credential: string;
					fetch: typeof fetch;
				}): NonNullable<
					PostgresConversationExecutionOptionsV1["candidateAdmission"]
				>;
			};
			const credential = "c".repeat(64);
			const app = createPreviewCandidateDecisionApp(adoption, credential);
			const apiRole = await readRole();
			return createApiPreviewCandidateAdmissionV1({
				binding: apiRole?.binding ?? claude,
				bindingSha256: apiRole?.bindingSha256 ?? receipt.bindingSha256,
				credential,
				instance: other,
				origin: "http://worker.test",
				async fetch(url, init) {
					const request = new Request(url, init);
					if (beforeRelease) {
						const body = await request.clone().json();
						if (
							typeof body === "object" &&
							body &&
							"action" in body &&
							body.action === "release"
						)
							await beforeRelease();
					}
					return app.fetch(request);
				},
			});
		},
		replacement: assemble(uid),
		assumptions,
		get decisions() {
			return Object.keys(map.data).filter((key) => key.startsWith("decision."));
		},
		close() {
			map.data.open = "false";
		},
		replaceCoordinatorIdentity(change: "object" | "receipt") {
			if (change === "object") {
				map.metadata.uid = other;
			} else {
				const state = readPreviewCandidateDecisionsV1(map.data);
				map.data = writePreviewCandidateDecisionsV1({
					...state,
					gate: { ...state.gate, markerVersion: "14" },
				});
			}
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
