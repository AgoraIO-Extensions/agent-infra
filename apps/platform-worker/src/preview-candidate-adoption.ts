import { randomUUID, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";
import {
	PreviewCandidateDecisionResponseV1Schema,
	parsePreviewCandidateDecisionRequestV1,
} from "@agent-infra/contracts/runtime";
import {
	type ClaudePaseoCandidateBindingV1,
	claudePaseoScopeIdentityV1,
	type PaseoStdioCandidateBindingV1,
	type PreviewCandidateAdoptionReceiptV1,
	type PreviewCandidateDecisionGateV1,
	type PreviewCandidateDecisionsV1,
	parsePreviewCandidateAdoptionReceiptV1,
	paseoStdioCandidateBindingFile,
	paseoStdioCandidateIdentityV1,
	previewCandidateAdoptionCoordinator,
	previewCandidateAdoptionMarker,
	previewCandidateAdoptionReceiptKey,
	previewCandidateDecisionLimit,
	previewCandidateDecisionOwner,
	previewCandidateReceiptDigest,
	previewCandidateRoleAssemblyV1,
	previewCandidateSha256,
	readPreviewCandidateDecisionsV1,
	writePreviewCandidateDecisionsV1,
} from "@agent-infra/model-catalog";
import { ConversationRuntimeHostError } from "@agent-infra/platform-core";
import type { V1ConfigMap, V1Pod, V1Secret } from "@kubernetes/client-node";
import type { ConversationRuntimeOptionsV2 } from "./conversation-runtime.js";
import type { WorkerKubernetesClientV1 } from "./kubernetes-client.js";

const invalid = () => new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
const acquisitionWindowMs = 30_000;

function field(secret: V1Secret, key: string) {
	return Buffer.from(secret.data?.[key] ?? "", "base64").toString("utf8");
}

type DecisionOwner = Parameters<typeof previewCandidateDecisionOwner>[0];

export function createWorkerPreviewCandidateAdoptionV1(options: {
	readonly client: WorkerKubernetesClientV1;
	readonly binding:
		| ClaudePaseoCandidateBindingV1
		| PaseoStdioCandidateBindingV1;
	readonly bindingSha256: string;
	readonly instance: string;
	readonly readCurrent: () => Promise<
		{ configurationRevision: number; runtimeRevision: number } | undefined
	>;
	readonly now?: () => number;
}) {
	const { client, binding, bindingSha256 } = options;
	const stdio = "driver" in binding ? binding : undefined;
	const identity =
		"driver" in binding
			? paseoStdioCandidateIdentityV1(binding)
			: claudePaseoScopeIdentityV1(binding);
	const process = randomUUID();
	const now = options.now ?? Date.now;
	// Kept only by the process that issued this registration. The Kubernetes
	// record survives restarts and cannot be picked up by a replacement process.
	const boundDecisions = new Map<
		string,
		{
			entry: string;
			coordinatorUid: string;
			gate: PreviewCandidateDecisionGateV1;
			token: string;
			issuedAt: number;
			phase: "acquiring" | "held" | "terminal";
			released?: boolean;
		}
	>();
	const key = previewCandidateDecisionOwner;
	const coordinatorName = previewCandidateAdoptionCoordinator;

	async function coordinator() {
		const object = await client.read<V1ConfigMap>("ConfigMap", coordinatorName);
		const [owner, ...others] = object?.metadata?.ownerReferences ?? [];
		if (
			!object ||
			object.metadata?.namespace !== client.namespace ||
			object.metadata.name !== coordinatorName ||
			!object.metadata.uid ||
			!object.metadata.resourceVersion ||
			object.metadata.deletionTimestamp ||
			others.length ||
			owner?.apiVersion !== "v1" ||
			owner.kind !== "Namespace" ||
			owner.name !== client.namespace ||
			owner.uid !== binding.target.namespaceUid ||
			owner.controller === true ||
			owner.blockOwnerDeletion === true
		)
			throw invalid();
		const state = readPreviewCandidateDecisionsV1(object.data);
		if (
			state.gate.namespaceUid !== binding.target.namespaceUid ||
			state.gate.installationId !== binding.target.installationId ||
			state.gate.scopeSha256 !== identity.sha256
		)
			throw invalid();
		return { object, state };
	}

	async function replace(
		object: V1ConfigMap,
		state: PreviewCandidateDecisionsV1,
	) {
		await client.replace({
			...object,
			data: writePreviewCandidateDecisionsV1(state),
		});
	}

	async function readMarker(gate: PreviewCandidateDecisionGateV1) {
		const marker = await client.read<V1Secret>(
			"Secret",
			previewCandidateAdoptionMarker,
		);
		if (
			!marker ||
			marker.metadata?.name !== previewCandidateAdoptionMarker ||
			marker.metadata.namespace !== client.namespace ||
			marker.metadata.uid !== gate.markerUid ||
			marker.metadata.resourceVersion !== gate.markerVersion ||
			marker.metadata.deletionTimestamp ||
			field(marker, "state") !== "deployed"
		)
			throw invalid();
		const receipt = parsePreviewCandidateAdoptionReceiptV1(
			JSON.parse(field(marker, previewCandidateAdoptionReceiptKey)),
		);
		if (
			receipt.markerUid !== gate.markerUid ||
			receipt.namespaceUid !== gate.namespaceUid ||
			receipt.slot !== binding.target.slot ||
			receipt.namespace !== client.namespace ||
			receipt.installationId !== gate.installationId ||
			receipt.clusterUid !== binding.target.clusterUid ||
			receipt.agentId !== binding.target.agentId ||
			receipt.imageDigest !== binding.target.imageDigest ||
			receipt.configurationRevision !== binding.target.configurationRevision ||
			(stdio &&
				(receipt.runtimeRevision !== stdio.target.runtimeRevision ||
					receipt.installed.runId !== String(stdio.target.installedRun) ||
					receipt.installed.attempt !==
						String(stdio.target.installedAttempt))) ||
			receipt.scopeSha256 !== identity.sha256 ||
			receipt.validUntil !== identity.validUntil ||
			receipt.source !== binding.scope.source ||
			receipt.validUntil <= now() ||
			receipt.bindingSha256 !== bindingSha256 ||
			receipt.scopeRelease.runId !== String(binding.scope.releaseRun) ||
			receipt.scopeRelease.attempt !== String(binding.scope.attempt) ||
			field(marker, "revision") !== String(receipt.revision) ||
			field(marker, "sourceSha") !== receipt.source ||
			field(marker, "runId") !== receipt.verified.runId ||
			field(marker, "attempt") !== receipt.verified.attempt ||
			(field(marker, "installedRunId") || field(marker, "runId")) !==
				receipt.installed.runId ||
			(field(marker, "installedAttempt") || field(marker, "attempt")) !==
				receipt.installed.attempt ||
			previewCandidateReceiptDigest(receipt) !== gate.receiptSha256
		)
			throw invalid();
		return receipt;
	}

	async function readActualRelease(receipt: PreviewCandidateAdoptionReceiptV1) {
		const [secret, ...unexpected] = await client.list<V1Secret>(
			"Secret",
			"name=agent-infra,owner=helm,status=deployed",
		);
		const encoded = secret?.data?.release;
		if (
			!encoded ||
			secret.metadata?.namespace !== receipt.namespace ||
			secret.metadata.name !==
				`sh.helm.release.v1.agent-infra.v${receipt.revision}` ||
			secret.metadata.deletionTimestamp ||
			unexpected.length
		)
			throw invalid();
		const payload = Buffer.from(
			Buffer.from(encoded, "base64").toString("utf8"),
			"base64",
		);
		const release = JSON.parse(
			gunzipSync(payload, { maxOutputLength: 32 * 1024 * 1024 }).toString(
				"utf8",
			),
		);
		const origin = release.config?.previewSlot;
		if (
			release.info?.status !== "deployed" ||
			release.name !== receipt.release ||
			release.namespace !== receipt.namespace ||
			release.version !== receipt.revision ||
			origin?.sourceSha !== receipt.source ||
			origin?.slot !== receipt.slot ||
			origin?.runId !== receipt.installed.runId ||
			origin?.attempt !== receipt.installed.attempt ||
			typeof release.manifest !== "string" ||
			previewCandidateSha256(release.manifest.trimEnd()) !==
				receipt.manifestSha256 ||
			typeof release.config?.deploymentPreflightResults !== "string" ||
			previewCandidateSha256(release.config.deploymentPreflightResults) !==
				receipt.archiveSha256
		)
			throw invalid();
	}

	async function readActualRole(
		receipt: PreviewCandidateAdoptionReceiptV1,
		role: "api" | "worker",
		instance?: string,
	) {
		const component = role === "api" ? "platform-api" : "platform-worker";
		const pods = (
			await client.list<V1Pod>(
				"Pod",
				`app.kubernetes.io/name=agent-infra,app.kubernetes.io/component=${component}`,
			)
		).filter((pod) => {
			if (pod.metadata?.namespace !== client.namespace) throw invalid();
			const current = pod.status?.containerStatuses?.find(
				(entry) => entry.name === component,
			);
			return !(
				["Failed", "Succeeded"].includes(pod.status?.phase ?? "") &&
				current?.state?.terminated?.finishedAt
			);
		});
		if (
			!pods.length ||
			pods.length > 16 ||
			(instance && !pods.some((pod) => pod.metadata?.uid === instance))
		)
			throw invalid();
		for (const pod of pods) {
			if (
				pod.metadata?.deletionTimestamp ||
				!pod.status?.conditions?.some(
					(condition) =>
						condition.type === "Ready" && condition.status === "True",
				)
			)
				throw invalid();
			const { image, assemblySha256, configurationSecret } =
				previewCandidateRoleAssemblyV1(pod, component);
			if (
				image !== receipt[role].image ||
				assemblySha256 !== receipt[role].assemblySha256
			)
				throw invalid();
			const secret = await client.read<V1Secret>("Secret", configurationSecret);
			const payload =
				secret?.data?.[
					stdio
						? paseoStdioCandidateBindingFile
						: "claude-paseo-candidate-binding.json"
				];
			if (
				!secret ||
				secret.metadata?.namespace !== client.namespace ||
				secret.metadata.name !== configurationSecret ||
				secret.metadata.uid !== receipt[role].configurationUid ||
				secret.metadata.deletionTimestamp ||
				secret.immutable !== true ||
				!payload ||
				previewCandidateSha256(Buffer.from(payload, "base64")) !==
					receipt.bindingSha256
			)
				throw invalid();
		}
	}

	async function release(
		owner: DecisionOwner,
		token?: string,
		assertCurrent?: () => Promise<void>,
	) {
		const ownerKey = key(owner);
		const held = boundDecisions.get(ownerKey);
		if (
			!held ||
			held.phase === "acquiring" ||
			(token !== undefined && held.token !== token)
		)
			throw invalid();
		held.phase = "terminal";
		for (let attempt = 0; attempt < 4; attempt++) {
			const { object, state } = await coordinator();
			if (
				object.metadata?.uid !== held.coordinatorUid ||
				!isDeepStrictEqual(state.gate, held.gate)
			)
				throw invalid();
			const original = state.decisions[owner.decision];
			if (original === undefined) {
				held.released = true;
				return;
			}
			if (original !== held.entry) throw invalid();
			const decisions = { ...state.decisions };
			delete decisions[owner.decision];
			if (assertCurrent) await assertCurrent();
			try {
				await replace(object, { ...state, decisions });
				held.released = true;
				return;
			} catch {
				// Observe only this process's completion after a lost response.
			}
		}
		throw invalid();
	}

	async function acquire(owner: DecisionOwner) {
		const ownerKey = key(owner);
		const initial = await coordinator();
		const coordinatorUid = initial.object.metadata?.uid;
		const observedAt = now();
		for (const [key, registration] of boundDecisions) {
			if (
				registration.released &&
				registration.issuedAt + acquisitionWindowMs <= observedAt
			)
				boundDecisions.delete(key);
		}
		if (
			!coordinatorUid ||
			boundDecisions.has(ownerKey) ||
			owner.issuedAt + acquisitionWindowMs <= observedAt ||
			owner.issuedAt > observedAt + acquisitionWindowMs
		)
			throw invalid();
		const token = randomUUID();
		const entry =
			options.instance +
			"." +
			previewCandidateSha256(
				JSON.stringify({
					ownerKey,
					coordinatorUid,
					process,
					token,
				}),
			);
		const registration = {
			entry,
			coordinatorUid,
			gate: initial.state.gate,
			token,
			issuedAt: owner.issuedAt,
			phase: "acquiring" as "acquiring" | "held" | "terminal",
		};
		boundDecisions.set(ownerKey, registration);
		let attempted = false;
		let held: Awaited<ReturnType<typeof coordinator>> | undefined;
		try {
			for (let attempt = 0; attempt < 4; attempt++) {
				const snapshot = attempt === 0 ? initial : await coordinator();
				const { object, state } = snapshot;
				if (
					object.metadata?.uid !== coordinatorUid ||
					!isDeepStrictEqual(state.gate, initial.state.gate)
				)
					throw invalid();
				if (attempted && state.decisions[owner.decision] === entry) {
					held = snapshot;
					break;
				}
				if (
					!state.open ||
					state.decisions[owner.decision] !== undefined ||
					Object.keys(state.decisions).length >= previewCandidateDecisionLimit
				)
					throw invalid();
				attempted = true;
				try {
					await replace(object, {
						...state,
						decisions: { ...state.decisions, [owner.decision]: entry },
					});
					held = snapshot;
					break;
				} catch {
					// Only the CAS just issued by this invocation is eligible for readback.
				}
			}
			if (!held && attempted) {
				const observed = await coordinator();
				if (
					observed.object.metadata?.uid === coordinatorUid &&
					isDeepStrictEqual(observed.state.gate, initial.state.gate) &&
					observed.state.decisions[owner.decision] === entry
				)
					held = observed;
			}
			if (!held) throw invalid();
		} catch (error) {
			if (!attempted) boundDecisions.delete(ownerKey);
			throw error;
		}
		registration.phase = "held";
		const { gate } = held.state;
		try {
			const receipt = await readMarker(gate);
			const [current] = await Promise.all([
				options.readCurrent(),
				readActualRelease(receipt),
				readActualRole(
					receipt,
					"api",
					owner.role === "api" ? owner.instance : undefined,
				),
				readActualRole(receipt, "worker", options.instance),
			]);
			if (
				!current ||
				current.configurationRevision !== receipt.configurationRevision ||
				current.runtimeRevision !== receipt.runtimeRevision ||
				!isDeepStrictEqual(await readMarker(gate), receipt)
			)
				throw invalid();
			const latest = await coordinator();
			if (
				latest.object.metadata?.uid !== held.object.metadata?.uid ||
				!isDeepStrictEqual(latest.state.gate, gate) ||
				latest.state.decisions[owner.decision] !== entry ||
				receipt.validUntil <= now()
			)
				throw invalid();
			return { receipt, token };
		} catch (error) {
			// No candidate side effect has started if the current projection was denied.
			await release(owner);
			throw error;
		}
	}

	return {
		acquire,
		release,
		localOwner(operation: string): DecisionOwner {
			return {
				role: "worker",
				instance: options.instance,
				process,
				decision: randomUUID(),
				issuedAt: now(),
				operation,
			};
		},
	};
}

/** Hold a Worker decision for the installed candidate and exact original Session. */
export function createWorkerCandidateDecisionHoldV1({
	stdio,
	candidate,
	expectedCandidateTarget,
	adoption: candidateAdoption,
}: {
	readonly stdio?: PaseoStdioCandidateBindingV1;
	readonly candidate?:
		| PaseoStdioCandidateBindingV1
		| ClaudePaseoCandidateBindingV1;
	readonly expectedCandidateTarget?: string;
	readonly adoption?: ReturnType<typeof createWorkerPreviewCandidateAdoptionV1>;
}): ConversationRuntimeOptionsV2["holdCandidateDecision"] {
	return candidate || expectedCandidateTarget
		? async ({ agentId, actorId, principalKind, operation, session }) => {
				if (agentId !== (candidate?.target.agentId ?? expectedCandidateTarget))
					return undefined;
				if (stdio && session && !session.paseoStdioCandidate) return undefined;
				if (
					session?.paseoStdioCandidate &&
					(!stdio ||
						!isDeepStrictEqual(
							session.paseoStdioCandidate,
							paseoStdioCandidateIdentityV1(stdio),
						))
				)
					throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
				if (
					!candidate ||
					!candidateAdoption ||
					(!(operation === "session.reserve" && principalKind === "worker") &&
						(principalKind !== "user" ||
							!candidate.scope.userIds.includes(actorId)))
				)
					throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
				const owner = candidateAdoption.localOwner(operation);
				const { receipt } = await candidateAdoption.acquire(owner);
				return Object.assign(
					(assertReleaseCurrent?: () => Promise<void>) =>
						candidateAdoption.release(owner, undefined, assertReleaseCurrent),
					{
						assertCurrent() {
							if (receipt.validUntil <= Date.now())
								throw new ConversationRuntimeHostError(
									"RUNTIME_CANDIDATE_RENEWAL_REVOKED",
									true,
									{ notSent: true },
								);
						},
					},
				);
			}
		: undefined;
}

export function createPreviewCandidateDecisionApp(
	adoption: ReturnType<typeof createWorkerPreviewCandidateAdoptionV1>,
	credential: string,
) {
	const expected = Buffer.from(`Bearer ${credential}`);
	return {
		async fetch(request: Request) {
			const supplied = Buffer.from(request.headers.get("authorization") ?? "");
			if (
				supplied.length !== expected.length ||
				!timingSafeEqual(supplied, expected)
			)
				return new Response(null, { status: 403 });
			if (request.method !== "POST") return new Response(null, { status: 405 });
			try {
				if (Number(request.headers.get("content-length") ?? 0) > 2048)
					throw invalid();
				const raw = await request.text();
				if (Buffer.byteLength(raw) > 2048) throw invalid();
				const parsed = parsePreviewCandidateDecisionRequestV1(JSON.parse(raw));
				if (!parsed.success) throw invalid();
				const { instance, process, decision, issuedAt, operation } =
					parsed.data;
				const owner = {
					role: "api" as const,
					instance,
					process,
					decision,
					issuedAt,
					operation,
				};
				if (parsed.data.action === "release") {
					await adoption.release(owner, parsed.data.token);
					return new Response(null, { status: 204 });
				}
				const { receipt, token } = await adoption.acquire(owner);
				return Response.json(
					PreviewCandidateDecisionResponseV1Schema.parse({
						decision,
						receipt,
						token,
					}),
					{
						headers: { "cache-control": "no-store" },
					},
				);
			} catch {
				return new Response(null, { status: 503 });
			}
		},
	};
}
