import { candidateMarker, candidateOperations, previewInputPolicyContents, type InputSlot } from "./preview-input-guards.ts";
import { isDeepStrictEqual } from "node:util";
import {
	parsePreviewCandidateAdoptionReceiptV1,
	previewCandidateAdoptionCoordinator,
	previewCandidateAdoptionMarker,
	previewCandidateAdoptionReceiptKey,
	previewCandidateReceiptDigest,
	previewCandidateSha256,
	type PreviewCandidateAdoptionReceiptV1,
	type PreviewCandidateDecisionGateV1,
	type PreviewCandidateDecisionsV1,
	readPreviewCandidateDecisionsV1,
	writePreviewCandidateDecisionsV1,
} from "../../packages/model-catalog/src/preview-candidate-adoption.ts";

type Kubectl = (args: string[]) => string;
type ObjectMetadata = {
	name: string;
	namespace: string;
	uid: string;
	resourceVersion: string;
	deletionTimestamp?: string;
	ownerReferences?: { apiVersion: string; kind: string; name: string; uid: string }[];
};
type Marker = { metadata: ObjectMetadata; data: Record<string, string> };
type Coordinator = { apiVersion: "v1"; kind: "ConfigMap"; metadata: ObjectMetadata; data: Record<string, string> };
type WriteFile = <T>(value: unknown, use: (path: string) => T) => T;

const invalid = () => new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");

function field(marker: Marker, key: string) {
	return Buffer.from(marker.data?.[key] ?? "", "base64").toString("utf8");
}

function gateFor(marker: Marker, receipt: PreviewCandidateAdoptionReceiptV1): PreviewCandidateDecisionGateV1 {
	if (marker.metadata.name !== previewCandidateAdoptionMarker ||
		marker.metadata.namespace !== receipt.namespace ||
		marker.metadata.uid !== receipt.markerUid ||
		marker.metadata.deletionTimestamp ||
		!marker.metadata.resourceVersion ||
		field(marker, "state") !== "deployed" ||
		field(marker, "namespaceUid") !== receipt.namespaceUid ||
		field(marker, "revision") !== String(receipt.revision) ||
		!isDeepStrictEqual(parsePreviewCandidateAdoptionReceiptV1(JSON.parse(field(marker, previewCandidateAdoptionReceiptKey))), receipt))
		throw invalid();
	return {
		namespaceUid: receipt.namespaceUid,
		installationId: receipt.installationId,
		markerUid: receipt.markerUid,
		markerVersion: marker.metadata.resourceVersion,
		receiptSha256: previewCandidateReceiptDigest(receipt),
		scopeSha256: receipt.scopeSha256,
	};
}

function sameInstallation(left: PreviewCandidateDecisionGateV1, right: PreviewCandidateDecisionGateV1) {
	return left.markerUid === right.markerUid && left.namespaceUid === right.namespaceUid &&
		left.installationId === right.installationId;
}

function sameReceipt(left: PreviewCandidateDecisionGateV1, right: PreviewCandidateDecisionGateV1) {
	return sameInstallation(left, right) && left.receiptSha256 === right.receiptSha256 &&
		left.scopeSha256 === right.scopeSha256;
}

function previousGateDrained(state: PreviewCandidateDecisionsV1, gate: PreviewCandidateDecisionGateV1) {
	return state.retired === true && !state.open && Object.keys(state.decisions).length === 0 &&
		sameInstallation(state.gate, gate) && !sameReceipt(state.gate, gate);
}

export function previewCandidateReleaseCoordinator(namespace: string, namespaceUid: string, kube: Kubectl, withFile: WriteFile) {
	const target = ["configmap", previewCandidateAdoptionCoordinator, "-n", namespace];
	const owner = { apiVersion: "v1", kind: "Namespace", name: namespace, uid: namespaceUid };
	const get = () => {
		const raw = kube(["get", ...target, "--ignore-not-found", "-o", "json"]);
		if (!raw) return null;
		const object: Coordinator = JSON.parse(raw);
		const meta = object.metadata;
		if (object.kind !== "ConfigMap" || object.apiVersion !== "v1" ||
			meta.name !== previewCandidateAdoptionCoordinator || meta.namespace !== namespace ||
			!meta.uid || !meta.resourceVersion || meta.deletionTimestamp ||
			!isDeepStrictEqual(meta.ownerReferences, [owner]))
			throw invalid();
		return { object, state: readPreviewCandidateDecisionsV1(object.data) };
	};
	const put = (object: Coordinator, state: PreviewCandidateDecisionsV1) => withFile(
		{ ...object, data: writePreviewCandidateDecisionsV1(state) },
		path => kube(["replace", "-f", path, "-o", "json"]),
	);
	const create = (state: PreviewCandidateDecisionsV1) => withFile({
		apiVersion: "v1",
		kind: "ConfigMap",
		metadata: { name: previewCandidateAdoptionCoordinator, namespace, ownerReferences: [owner] },
		data: writePreviewCandidateDecisionsV1(state),
	}, path => kube(["create", "-f", path, "-o", "json"]));
	const marker = (): Marker => JSON.parse(kube(["get", "secret", previewCandidateAdoptionMarker, "-n", namespace, "-o", "json"]));
	return {
		close(current: Marker) {
			const rawReceipt = field(current, previewCandidateAdoptionReceiptKey);
			if (!rawReceipt) return;
			const receipt = parsePreviewCandidateAdoptionReceiptV1(JSON.parse(rawReceipt));
			const gate = gateFor(current, receipt);
			let coordinatorUid: string | undefined;
			for (let attempt = 0; attempt < 20; attempt++) {
				const existing = get();
				if (coordinatorUid !== undefined && existing?.object.metadata.uid !== coordinatorUid)
					throw invalid();
				if (!isDeepStrictEqual(gateFor(marker(), receipt), gate)) throw invalid();
				if (existing) coordinatorUid = existing.object.metadata.uid;
				const bound = existing && sameReceipt(existing.state.gate, gate);
				if (existing && !bound && !previousGateDrained(existing.state, gate)) throw invalid();
				if (bound && existing.state.retired && Object.keys(existing.state.decisions).length === 0)
					return;
				try {
					if (!existing) create({ gate, open: false, retired: true, decisions: {} });
					else if (!bound) put(existing.object, { gate, open: false, retired: true, decisions: {} });
					else if (!existing.state.retired) put(existing.object, { ...existing.state, open: false, retired: true });
				} catch {
					// A concurrent registration or lost response requires a fresh observation.
				}
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
			}
			throw invalid();
		},
		open(receipt: PreviewCandidateAdoptionReceiptV1) {
			const gate = gateFor(marker(), receipt);
			const existing = get();
			if (existing?.state.open) {
				if (!isDeepStrictEqual(existing.state.gate, gate)) throw invalid();
				return;
			}
			if (existing && Object.keys(existing.state.decisions).length) throw invalid();
			// ResourceVersion fences the write. Only a new receipt can replace a retired gate.
			const boundToReceipt = existing && sameReceipt(existing.state.gate, gate);
			if (boundToReceipt && (existing.state.retired || !isDeepStrictEqual(existing.state.gate, gate)))
				throw invalid();
			const state = { gate, open: false, decisions: {} };
			if (existing && !boundToReceipt) {
				if (!previousGateDrained(existing.state, gate)) throw invalid();
				put(existing.object, state);
			} else if (!existing) create(state);
			const bound = get();
			if (!bound || !isDeepStrictEqual(bound.state, state) ||
				!isDeepStrictEqual(gateFor(marker(), receipt), gate))
				throw invalid();
			put(bound.object, { ...state, open: true });
			const opened = get();
			if (!opened || opened.object.metadata.uid !== bound.object.metadata.uid ||
				!opened.state.open || !isDeepStrictEqual(opened.state.gate, gate) ||
				!isDeepStrictEqual(gateFor(marker(), receipt), gate))
				throw invalid();
		},
	};
}

export function verifyPreviewCandidateRecordProtection(slot: InputSlot, namespace: string, kube: Kubectl) {
	for (const [suffix, rule] of Object.entries({
		"candidate-marker": candidateMarker({ slot }),
		"candidate-operations": candidateOperations({ slot }),
	})) {
		const name = namespace + "-" + suffix;
		const policy = JSON.parse(kube(["get", "validatingadmissionpolicy", name, "-o", "json"]));
		const binding = JSON.parse(kube(["get", "validatingadmissionpolicybinding", name, "-o", "json"]));
		const { spec } = previewInputPolicyContents(policy);
		if (policy.apiVersion !== "admissionregistration.k8s.io/v1" ||
			binding.apiVersion !== "admissionregistration.k8s.io/v1" ||
			policy.metadata?.name !== name || binding.metadata?.name !== name ||
			policy.metadata?.deletionTimestamp || binding.metadata?.deletionTimestamp ||
			(policy.status?.typeChecking?.expressionWarnings ?? []).length !== 0 ||
			policy.status?.observedGeneration !== policy.metadata?.generation ||
			!isDeepStrictEqual(spec, { failurePolicy: "Fail", ...rule }) ||
			!isDeepStrictEqual(binding.spec, { policyName: name, validationActions: ["Deny"] }))
			throw invalid();
	}
}

export const previewCandidatePlanKey = "claudePaseoPlan";

export type PreviewCandidatePlan = Pick<
	PreviewCandidateAdoptionReceiptV1,
	"plan" | "slot" | "namespaceUid" | "installationId" | "scopeSha256" |
	"validUntil" | "source" | "bindingSha256" | "archiveSha256"
> & {
	installation?: {
		archive: string;
		assemblySha256: string;
		priorRevision: number;
		writer: PreviewCandidateAdoptionReceiptV1["installed"];
	};
};

function writer(value?: PreviewCandidateAdoptionReceiptV1["installed"]) {
	return value && Object.keys(value).length === 2 &&
		[value.runId, value.attempt].every(field => typeof field === "string" && /^[1-9][0-9]{0,19}$/u.test(field));
}

export function parsePreviewCandidatePlan(raw: string): PreviewCandidatePlan {
	const value = JSON.parse(raw) as PreviewCandidatePlan;
	if (!value || Object.keys(value).length !== (value.installation ? 10 : 9) || !["p2", "p3", "p4", "p5"].includes(value.slot) ||
		![value.namespaceUid, value.installationId].every((field) => typeof field === "string" && /^[a-f0-9-]{36}$/u.test(field)) ||
		![value.scopeSha256, value.bindingSha256, value.archiveSha256].every((field) => typeof field === "string" && /^[a-f0-9]{64}$/u.test(field)) ||
		typeof value.source !== "string" || !/^[a-f0-9]{40}$/u.test(value.source) ||
		!Number.isSafeInteger(value.validUntil) || value.validUntil <= 0 ||
		!writer(value.plan) || (value.installation && (
			Object.keys(value.installation).length !== 4 || !writer(value.installation.writer) ||
			typeof value.installation.assemblySha256 !== "string" || !/^[a-f0-9]{64}$/u.test(value.installation.assemblySha256) ||
			!Number.isSafeInteger(value.installation.priorRevision) || value.installation.priorRevision < 1 ||
			typeof value.installation.archive !== "string" || !value.installation.archive ||
			Buffer.byteLength(value.installation.archive) > 1000 * 1024 ||
			previewCandidateSha256(value.installation.archive) !== value.archiveSha256)))
		throw invalid();
	return value;
}

export function readPendingPreviewCandidateAdoption(
	namespace: string,
	namespaceUid: string,
	kube: Kubectl,
	includeOpen = false,
	includeRetired = false,
) {
	const raw = kube(["get", "secret", previewCandidateAdoptionMarker, "-n", namespace,
		"--ignore-not-found", "-o", "json"]);
	if (!raw) return undefined;
	const marker: Marker = JSON.parse(raw);
	if (marker.metadata.namespace !== namespace ||
		marker.metadata.name !== previewCandidateAdoptionMarker ||
		marker.metadata.deletionTimestamp || !marker.metadata.uid ||
		!marker.metadata.resourceVersion || field(marker, "namespaceUid") !== namespaceUid)
		throw invalid();
	const state = field(marker, "state");
	const plan = field(marker, previewCandidatePlanKey);
	if (state === "changing" && plan)
		return { plan: parsePreviewCandidatePlan(plan), markerUid: marker.metadata.uid, markerVersion: marker.metadata.resourceVersion };
	const receipt = field(marker, previewCandidateAdoptionReceiptKey);
	if (state === "deployed" && receipt) {
		const adopted = parsePreviewCandidateAdoptionReceiptV1(JSON.parse(receipt));
		const rawCoordinator = kube(["get", "configmap", previewCandidateAdoptionCoordinator, "-n", namespace,
			"--ignore-not-found", "-o", "json"]);
		if (rawCoordinator) {
			const coordinator = readPreviewCandidateDecisionsV1(JSON.parse(rawCoordinator).data);
			const gate = gateFor(marker, adopted);
			if (sameReceipt(coordinator.gate, gate)) {
				if ((coordinator.retired && !includeRetired) || (coordinator.open && !includeOpen)) return undefined;
				if (!includeRetired && !isDeepStrictEqual(coordinator.gate, gate)) throw invalid();
			} else if (!previousGateDrained(coordinator, gate)) throw invalid();
		}
		return { receipt: adopted, plan: adopted, markerUid: marker.metadata.uid, markerVersion: marker.metadata.resourceVersion };
	}
	return undefined;
}

export const previewPreviousAdoptionKey = "previousClaudePaseoAdoption";

export function readPreviewCandidateWithdrawalAdoption(namespace: string, namespaceUid: string, kube: Kubectl) {
	const raw = kube(["get", "secret", previewCandidateAdoptionMarker, "-n", namespace,
		"--ignore-not-found", "-o", "json"]);
	if (!raw) return undefined;
	const marker: Marker = JSON.parse(raw);
	// Ordinary slots and replacements have no candidate receipt to withdraw.
	if (field(marker, "state") === "deployed" && field(marker, previewCandidateAdoptionReceiptKey)) {
		const current = readPendingPreviewCandidateAdoption(namespace, namespaceUid, kube, true, true);
		return current?.receipt && { ...current, receipt: current.receipt, branch: undefined };
	}
	const resumed = previousPreviewCandidateWithdrawal(marker, namespace, namespaceUid, kube);
	return resumed && { ...resumed, markerUid: marker.metadata.uid, markerVersion: marker.metadata.resourceVersion };
}

export function previousPreviewCandidateWithdrawal(marker: Marker, namespace: string, namespaceUid: string, kube: Kubectl) {
	const raw = field(marker, previewPreviousAdoptionKey);
	if (field(marker, "state") !== "changing" || !raw || field(marker, "intent") ||
		field(marker, previewCandidatePlanKey) || field(marker, "claudePaseoWithdrawal")) return undefined;
	if (marker.metadata.name !== previewCandidateAdoptionMarker || marker.metadata.namespace !== namespace ||
		!marker.metadata.uid || !marker.metadata.resourceVersion || marker.metadata.deletionTimestamp ||
		field(marker, "namespaceUid") !== namespaceUid) throw invalid();
	const receipt = parsePreviewCandidateAdoptionReceiptV1(JSON.parse(raw));
	const prior = JSON.parse(field(marker, "previousDeployment"));
	const priorVerification = prior.verification ?? { runId: prior.runId, attempt: prior.attempt };
	if (receipt.markerUid !== marker.metadata.uid || receipt.namespace !== namespace || receipt.namespaceUid !== namespaceUid ||
		receipt.revision !== prior.revision || receipt.source !== prior.sourceSha ||
		receipt.installed.runId !== prior.runId || receipt.installed.attempt !== prior.attempt ||
		!isDeepStrictEqual(receipt.verified, priorVerification)) throw invalid();
	const current: Coordinator = JSON.parse(kube(["get", "configmap", previewCandidateAdoptionCoordinator, "-n", namespace, "-o", "json"]));
	const owner = { apiVersion: "v1", kind: "Namespace", name: namespace, uid: namespaceUid };
	if (current.kind !== "ConfigMap" || current.apiVersion !== "v1" ||
		current.metadata?.name !== previewCandidateAdoptionCoordinator || current.metadata.namespace !== namespace ||
		!current.metadata.uid || !current.metadata.resourceVersion || current.metadata.deletionTimestamp ||
		!isDeepStrictEqual(current.metadata.ownerReferences, [owner])) throw invalid();
	const state = readPreviewCandidateDecisionsV1(current.data);
	if (!state.retired || state.open || Object.keys(state.decisions).length ||
		state.gate.markerUid !== receipt.markerUid || state.gate.namespaceUid !== receipt.namespaceUid ||
		state.gate.installationId !== receipt.installationId || state.gate.scopeSha256 !== receipt.scopeSha256 ||
		state.gate.receiptSha256 !== previewCandidateReceiptDigest(receipt)) throw invalid();
	return { receipt, branch: prior.branch as string };
}

export function readPreviousPreviewCandidateAdoption(namespace: string, namespaceUid: string, kube: Kubectl) {
	const raw = kube(["get", "secret", previewCandidateAdoptionMarker, "-n", namespace, "-o", "json"]);
	const marker: Marker = JSON.parse(raw);
	if (marker.metadata.namespace !== namespace || marker.metadata.name !== previewCandidateAdoptionMarker ||
		marker.metadata.deletionTimestamp || field(marker, "namespaceUid") !== namespaceUid ||
		field(marker, "state") !== "changing") throw invalid();
	const value = field(marker, previewPreviousAdoptionKey);
	if (!value) return undefined;
	const receipt = parsePreviewCandidateAdoptionReceiptV1(JSON.parse(value));
	if (receipt.markerUid !== marker.metadata.uid || receipt.namespaceUid !== namespaceUid || receipt.namespace !== namespace)
		throw invalid();
	return receipt;
}

export function verifyPreviewCandidatePlanScope(plan: PreviewCandidatePlan, input: {
	readonly scope: { readonly claudePaseo: { readonly installationId: string; readonly namespaceUid: string }; readonly source: string; readonly validUntil: number };
	readonly scopePayload: string;
}, now = Date.now()) {
	const scope = input.scope;
	if (scope.claudePaseo.namespaceUid !== plan.namespaceUid ||
		scope.claudePaseo.installationId !== plan.installationId ||
		scope.source !== plan.source || scope.validUntil !== plan.validUntil ||
		scope.validUntil <= now || previewCandidateSha256(input.scopePayload) !== plan.scopeSha256)
		throw invalid();
}
