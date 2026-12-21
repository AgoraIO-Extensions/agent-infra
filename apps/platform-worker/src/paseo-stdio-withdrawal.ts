import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	PaseoStdioCandidateIdentityV1Schema,
	PaseoStdioCandidateTargetV1Schema,
} from "@agent-infra/contracts/runtime";
import {
	parsePreviewCandidateAdoptionReceiptV1,
	previewCandidateAdoptionCoordinator,
	previewCandidateAdoptionMarker,
	previewCandidateReceiptDigest,
	readPreviewCandidateDecisionsV1,
} from "@agent-infra/model-catalog";
import type { readPaseoStdioWithdrawalSessionsV1 } from "@agent-infra/platform-store";
import type { V1ConfigMap, V1Secret } from "@kubernetes/client-node";
import { createProductionConversationRuntimeResolverV2 } from "./conversation-deployment.js";
import type { WorkerKubernetesClientV1 } from "./kubernetes-client.js";

type ReadOriginals = (
	input: Omit<
		Parameters<typeof readPaseoStdioWithdrawalSessionsV1>[0],
		"databaseUrl"
	>,
) => ReturnType<typeof readPaseoStdioWithdrawalSessionsV1>;

const scopeSchema = PaseoStdioCandidateIdentityV1Schema.pick({
	sha256: true,
	validUntil: true,
});

const unavailable = () => new Error("PASEO_STDIO_WITHDRAWAL_UNAVAILABLE");

/** The replacement reads the retired installation through the same protected objects used for admission. */
async function readWithdrawalAuthority(
	client: WorkerKubernetesClientV1,
	target: ReturnType<typeof PaseoStdioCandidateTargetV1Schema.parse>,
	scope: ReturnType<typeof scopeSchema.parse>,
) {
	const [marker, coordinator] = await Promise.all([
		client.read<V1Secret>("Secret", previewCandidateAdoptionMarker),
		client.read<V1ConfigMap>("ConfigMap", previewCandidateAdoptionCoordinator),
	]);
	const namespace = `agent-infra-preview-${target.slot}`;
	const [owner, ...others] = coordinator?.metadata?.ownerReferences ?? [];
	if (
		client.namespace !== namespace ||
		marker?.apiVersion !== "v1" ||
		marker.kind !== "Secret" ||
		marker.metadata?.name !== previewCandidateAdoptionMarker ||
		marker.metadata.namespace !== namespace ||
		!marker.metadata.uid ||
		!marker.metadata.resourceVersion ||
		marker.metadata.deletionTimestamp ||
		coordinator?.apiVersion !== "v1" ||
		coordinator.kind !== "ConfigMap" ||
		coordinator.metadata?.name !== previewCandidateAdoptionCoordinator ||
		coordinator.metadata.namespace !== namespace ||
		!coordinator.metadata.uid ||
		!coordinator.metadata.resourceVersion ||
		coordinator.metadata.deletionTimestamp ||
		others.length !== 0 ||
		owner?.apiVersion !== "v1" ||
		owner.kind !== "Namespace" ||
		owner.name !== namespace ||
		owner.uid !== target.namespaceUid ||
		owner.controller === true ||
		owner.blockOwnerDeletion === true
	)
		throw unavailable();

	const field = (key: string) =>
		Buffer.from(marker.data?.[key] ?? "", "base64").toString("utf8");
	if (
		field("state") !== "changing" ||
		field("namespaceUid") !== target.namespaceUid
	)
		throw unavailable();
	const old = parsePreviewCandidateAdoptionReceiptV1(
		JSON.parse(field("previousClaudePaseoAdoption")),
	);
	const withdrawal: {
		exit?: unknown;
		scope?: {
			namespace?: unknown;
			paseoStdio?: unknown;
			identitySha256?: unknown;
			validUntil?: unknown;
			stdioBindingSha256?: unknown;
		};
	} | null = JSON.parse(field("claudePaseoWithdrawal"));
	const recorded = withdrawal?.scope;
	const recordedTarget = PaseoStdioCandidateTargetV1Schema.parse(
		recorded?.paseoStdio,
	);
	const { gate, open, retired, decisions } = readPreviewCandidateDecisionsV1(
		coordinator.data,
	);
	const receiptSha256 = previewCandidateReceiptDigest(old);
	if (
		open ||
		retired !== true ||
		Object.keys(decisions).length !== 0 ||
		gate.markerUid !== marker.metadata.uid ||
		gate.namespaceUid !== target.namespaceUid ||
		gate.installationId !== target.installationId ||
		gate.receiptSha256 !== receiptSha256 ||
		gate.scopeSha256 !== scope.sha256 ||
		old.markerUid !== gate.markerUid ||
		old.namespaceUid !== gate.namespaceUid ||
		old.installationId !== gate.installationId ||
		old.namespace !== namespace ||
		old.slot !== target.slot ||
		old.clusterUid !== target.clusterUid ||
		old.agentId !== target.agentId ||
		old.configurationRevision !== target.configurationRevision ||
		old.runtimeRevision !== target.runtimeRevision ||
		old.imageDigest !== target.imageDigest ||
		old.installed.runId !== String(target.installedRun) ||
		old.installed.attempt !== String(target.installedAttempt) ||
		old.scopeSha256 !== scope.sha256 ||
		old.validUntil !== scope.validUntil ||
		typeof withdrawal?.exit !== "string" ||
		!Number.isFinite(Date.parse(withdrawal.exit)) ||
		recorded?.namespace !== namespace ||
		recorded.identitySha256 !== scope.sha256 ||
		recorded.validUntil !== scope.validUntil ||
		recorded.stdioBindingSha256 !== old.bindingSha256 ||
		!isDeepStrictEqual(recordedTarget, target)
	)
		throw unavailable();

	// The writer updates the changing marker to save its host-set digest between stages.
	// Bind the previous deployment and the immutable withdrawal facts across that update.
	return {
		gate,
		coordinatorUid: coordinator.metadata.uid,
		exit: withdrawal.exit,
		sourceCommit: old.source,
	};
}

/** The protected writer retains the full original target and scope across both reads. */
export async function verifyPaseoStdioWithdrawalHostsV1(
	input: Pick<
		Parameters<typeof createProductionConversationRuntimeResolverV2>[0],
		"workload" | "signing" | "serviceToken" | "connectionInstallBootstrap"
	> & {
		readonly targetInput: unknown;
		readonly scope: { readonly sha256: string; readonly validUntil: number };
		readonly expectedHostSet?: string;
		readonly signal: AbortSignal;
		readonly readOriginals: ReadOriginals;
	},
) {
	const { workload, signal, expectedHostSet } = input;
	try {
		const target = PaseoStdioCandidateTargetV1Schema.parse(input.targetInput);
		const scope = scopeSchema.parse(input.scope);
		signal.throwIfAborted();
		if (
			workload.policy.namespace !== `agent-infra-preview-${target.slot}` ||
			workload.paseoStdioCandidate ||
			(target.browserScopeSha256 && workload.claudePaseoCandidate) ||
			(expectedHostSet !== undefined && Date.now() < scope.validUntil)
		)
			throw unavailable();

		const authority = await readWithdrawalAuthority(
			workload.client,
			target,
			scope,
		);
		signal.throwIfAborted();
		const read = () =>
			input.readOriginals({
				target,
				scope,
				sourceCommit: authority.sourceCommit,
			});
		const originals = await read();
		signal.throwIfAborted();
		const sha256 = createHash("sha256")
			.update(JSON.stringify({ target, scope, authority, originals }))
			.digest("hex");
		if (expectedHostSet === undefined)
			return { sha256, checked: originals.length };
		if (expectedHostSet !== sha256) throw unavailable();

		const resolve = createProductionConversationRuntimeResolverV2({
			workload,
			signing: input.signing,
			serviceToken: input.serviceToken,
			withdrawalValidUntil: scope.validUntil,
			...(input.connectionInstallBootstrap && {
				connectionInstallBootstrap: input.connectionInstallBootstrap,
			}),
		});
		for (const { state, registeredRuntime } of originals) {
			signal.throwIfAborted();
			const { sandbox } = state;
			const route = await resolve({
				agentId: sandbox.agentId,
				conversationId: sandbox.sessionId,
				principal: sandbox.principal,
				sessionGeneration: sandbox.generation,
				signal,
				purpose: "control",
				command: "session.status",
				workload: null,
				sandboxResource: state,
				registeredRuntime,
				...(state.controlSource && { archiveRecovery: true as const }),
			});
			if (
				state.controlSource ? !route.archiveTarget : !route.originalStatusOnly
			)
				throw unavailable();
		}
		const current = await read();
		const currentAuthority = await readWithdrawalAuthority(
			workload.client,
			target,
			scope,
		);
		signal.throwIfAborted();
		if (
			!isDeepStrictEqual(originals, current) ||
			!isDeepStrictEqual(authority, currentAuthority)
		)
			throw unavailable();
		return { sha256, checked: originals.length };
	} catch {
		throw unavailable();
	}
}
