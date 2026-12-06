import assert from "node:assert/strict";
import { renameSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { matchesInstalledPreviewSlot, previewNamespace, type PreviewSlot } from "./preview-slot.ts";
import { safeId, sha256, type AdmissionProof, type TaskHandle } from "./preview-task-journey.ts";
import { requirePreviewAcceptanceAgentBody } from "./task-acceptance-provision.ts";

export const previewTaskTemplates = ["opencode", "codex", "claude", "pi"] as const;
export const previewNewAgent = "preview-new-agent";
const hash = /^[0-9a-f]{64}$/u;
type Job = { run: string; attempt: string };
type Binding = Job & {
	slot: PreviewSlot; namespace: string; revision: number; sourceSha: string; version: null; oidcReceiptSha256: string; issuerSha256: string;
};
type Samples = Record<string, { agentId: string; submitAs: string; template?: string }>;
type Template = typeof previewTaskTemplates[number];
type TaskInput = {
	owner?: string;
	agents?: Samples;
	recheck?: Job;
	previewCreate?: { template: Template; body?: unknown; key: string };
	application?: unknown;
};

export function parsePreviewTaskInput(value: unknown, invalid: string, prepareAgentSchema?: () => void) {
	assert(value && typeof value === "object" && !Array.isArray(value), invalid);
	const { owner, agents, recheck, previewCreate, application } = value as TaskInput;
	assert(!application && !Object.hasOwn(value, "previewSample") && agents &&
		typeof owner === "string" && /^papi_[A-Za-z0-9_-]{43}$/u.test(owner) &&
		(recheck == null || [recheck.run, recheck.attempt].every(part => typeof part === "string" && /^[1-9][0-9]{0,19}$/u.test(part))) &&
		(!previewCreate || previewTaskTemplates.includes(previewCreate.template) &&
			typeof previewCreate.key === "string" && /^accept-[a-f0-9]{32}$/u.test(previewCreate.key)), invalid);
	const checks = previewTaskTemplates.map(template => ({ id: template as string, template, agent: agents[template]! }));
	assert(checks.every(({ agent }) => safeId(agent?.agentId) && (agent.submitAs === "owner" || (recheck && agent.submitAs === "other"))) &&
		new Set(checks.map(({ agent }) => agent.agentId)).size === checks.length, invalid);
	if (previewCreate && !recheck) requirePreviewAcceptanceAgentBody(previewCreate.template, previewCreate.body, invalid, prepareAgentSchema);
	return { owner, recheck, previewCreate, checks };
}

type Client = (args: string[], input?: string) => string;

export const acceptanceRunKey = (run: string, attempt: string, revision: number, sourceSha: string) =>
	"accept-" + sha256([run, attempt, revision, sourceSha].join("/")).slice(0, 32);

export function previewOidcEvidence(slot: PreviewSlot, live: any, attestation: any, certificate: any) {
	const invalid = "PREVIEW_ACCEPT_OIDC_EVIDENCE_INVALID";
	const origin = URL.parse(live?.publicOrigin ?? "");
	assert(origin?.protocol === "https:" && origin.origin === live.publicOrigin && origin.origin === certificate?.publicOrigin &&
		origin.hostname === certificate?.ingress?.host && live?.platformWeb?.loginMode === "oidc" &&
		matchesInstalledPreviewSlot(live.previewSlot?.slot, slot), invalid);
	assert(attestation?.origin === origin.origin && hash.test(attestation.receiptSha256) &&
		attestation.users?.boundInDeploymentIdentities === true, invalid);
	const api = live.configuration?.api;
	const identities = JSON.parse(Buffer.from(api?.["deployment-identities.json"] ?? "", "base64").toString("utf8"));
	const ownerId = identities?.subjects?.owner?.userId;
	assert(typeof ownerId === "string" && ownerId && sha256(ownerId).slice(0, 16) === attestation.users.owner, invalid);
	const oidc = JSON.parse(Buffer.from(api?.["oidc.json"] ?? "", "base64").toString("utf8"));
	const url = URL.parse(oidc?.issuer ?? "");
	assert(url?.protocol === "https:" && !url.username && !url.password && !url.hash && !url.search, invalid);
	return { origin: origin.origin, ownerId, oidcReceiptSha256: attestation.receiptSha256 as string, issuerSha256: sha256(oidc.issuer) };
}

function getAdmission(job: Job, slot: PreviewSlot, namespaceUid: string, kube: Client) {
	const namespace = previewNamespace(slot);
	assert(safeId(namespaceUid) && [job.run, job.attempt].every(value => typeof value === "string" && /^[1-9][0-9]{0,19}$/u.test(value)),
		"PREVIEW_ACCEPT_ORIGINAL_INVALID");
	const name = "preview-accept-" + job.run + "-" + job.attempt;
	const invalid = "PREVIEW_ACCEPT_ADMISSION_UNAVAILABLE";
	try {
		const secret = JSON.parse(kube(["get", "secret", name, "-n", namespace, "-o", "json"]));
		const meta = secret.metadata;
		const owners = meta?.ownerReferences;
		assert(secret.apiVersion === "v1" && secret.kind === "Secret" && secret.type === "Opaque" && meta.name === name &&
			meta.namespace === namespace && !meta.deletionTimestamp && Array.isArray(owners) && owners.length === 1 &&
			owners[0].apiVersion === "v1" && owners[0].kind === "Namespace" && owners[0].name === namespace && owners[0].uid === namespaceUid);
		return secret;
	} catch { throw new Error(invalid); }
}

export function previewOriginalTaskHandles(
	job: Job, current: Binding, namespaceUid: string, agents: Samples, kube: Client,
) {
	const object = getAdmission(job, current.slot, namespaceUid, kube);
	const decode = (field: string) => JSON.parse(Buffer.from(object.data?.[field] ?? "", "base64").toString("utf8"));
	const checkpoint = Object.hasOwn(object.data ?? {}, "checkpoint.json");
	const invalid = "PREVIEW_ACCEPT_ORIGINAL_INVALID";
	assert(checkpoint || object.immutable === true, invalid);
	const prior = checkpoint ? decode("checkpoint.json") : decode("receipt.json");
	const handles = checkpoint ? prior.tasks : decode("tasks.json");
	assert(prior?.kind === "agent-infra-hosted-task-accept" && prior.run === job.run && prior.attempt === job.attempt &&
		matchesInstalledPreviewSlot(prior.slot, current.slot) &&
		(prior.namespace === current.namespace || current.slot === "p1" && prior.namespace === undefined) &&
		!prior.originalAdmission && prior.revision === current.revision && prior.sourceSha === current.sourceSha &&
		prior.version === current.version && prior.oidcReceiptSha256 === current.oidcReceiptSha256 &&
		(!checkpoint || safeId(object.metadata.uid) && prior.secretUid === object.metadata.uid && prior.issuerSha256 === current.issuerSha256), invalid);
	assert(handles && typeof handles === "object" && !Array.isArray(handles) && Object.keys(handles).length > 0, invalid);
	const key = acceptanceRunKey(job.run, job.attempt, current.revision, current.sourceSha);
	const tasks: Record<string, TaskHandle> = {};
	for (const id of Object.keys(handles)) assert(Object.hasOwn(agents, id), invalid);
	for (const id of Object.keys(agents)) {
		const handle = handles[id];
		const agent = agents[id]!;
		const proof = id === previewNewAgent ? prior.previewNewAgent ?? prior.templates?.[id] : prior.templates?.[id];
		if (!handle && checkpoint && proof?.admission?.lastHttpStatus !== 202) continue;
		assert(safeId(agent.agentId) && safeId(handle?.conversationId) && safeId(handle?.executionId) &&
			(id !== previewNewAgent || proof?.template === agent.template) &&
			proof?.admission?.key === key + "-" + id && proof.admission.lastHttpStatus === 202 &&
			proof.admission.agentSha256 === sha256(agent.agentId) && proof.sample?.agentSha256 === proof.admission.agentSha256 &&
			proof.sample.sessionSha256 === sha256(handle.conversationId) && proof.sample.executionSha256 === sha256(handle.executionId) &&
			(!checkpoint || safeId(proof.messageId)), invalid);
		tasks[id] = { conversationId: handle.conversationId, executionId: handle.executionId };
	}
	return tasks;
}

export function previewTaskCheckpoint(current: Binding & { kind: string }, namespaceUid: string, secretUid: string, file: string, kube: Client) {
	const object = getAdmission(current, current.slot, namespaceUid, kube);
	const invalid = "PREVIEW_ACCEPT_CHECKPOINT_INVALID";
	assert(isAbsolute(file) && safeId(secretUid) && object.metadata.uid === secretUid && object.metadata.resourceVersion &&
		object.immutable !== true && Object.keys(object.data ?? {}).length === 0 && hash.test(current.issuerSha256), invalid);
	const saved = {
		...current, secretUid, templates: {} as Record<string, AdmissionProof & { template?: string }>, tasks: {} as Record<string, TaskHandle>,
	};
	let version = object.metadata.resourceVersion;
	writeFileSync(file, "{}\n", { mode: 0o600, flag: "wx" });
	return (id: string, task: TaskHandle, evidence: AdmissionProof & { template?: string }) => {
		saved.templates[id] = evidence;
		saved.tasks[id] = { conversationId: task.conversationId, executionId: task.executionId };
		const encoded = Buffer.from(JSON.stringify(saved)).toString("base64");
		const updated = JSON.parse(kube(["replace", "-n", current.namespace, "-f", "-", "-o", "json"], JSON.stringify({
			apiVersion: "v1", kind: "Secret", type: "Opaque",
			metadata: { name: object.metadata.name, namespace: current.namespace, uid: secretUid, resourceVersion: version,
				ownerReferences: object.metadata.ownerReferences },
			data: { "checkpoint.json": encoded },
		})));
		assert(updated.metadata?.uid === secretUid && updated.metadata.resourceVersion &&
			updated.data?.["checkpoint.json"] === encoded, invalid);
		version = updated.metadata.resourceVersion;
		const next = file + ".next";
		writeFileSync(next, JSON.stringify(saved.tasks) + "\n", { mode: 0o600, flag: "wx" });
		renameSync(next, file);
	};
}
