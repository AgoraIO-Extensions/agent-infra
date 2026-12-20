import { gunzipSync } from "node:zlib";
import { safeId, sha256, type TaskHandle } from "./preview-task-journey.ts";

export const taskTemplates = ["opencode", "codex", "claude", "pi"] as const;
export const previewNewAgent = "preview-new-agent";
export const taskReceiptKind = "agent-infra-hosted-task-accept";
export type TaskTemplate = typeof taskTemplates[number];
export type TaskRun = { run: string; attempt: string };
export type TaskRelease = { revision: number; sourceSha: string; version: string | null; oidcReceiptSha256: string };

const hash = /^[0-9a-f]{64}$/u;
const registryPrefix = /^[a-z0-9.-]+(?::\d+)?(?:\/[a-z0-9._-]+)+$/u;
export const sourceTaskRun = (source?: Partial<TaskRun>): source is TaskRun =>
	[source?.run, source?.attempt].every(value => typeof value === "string" && /^[1-9][0-9]{0,19}$/u.test(value));
export const acceptanceRunKey = (run: string, attempt: string, revision: number, sourceSha: string) =>
	"accept-" + sha256([run, attempt, revision, sourceSha].join("/")).slice(0, 32);

export function matchesOriginalTaskRelease(receipt: any, source: TaskRun, current: TaskRelease): boolean {
	return receipt?.kind === taskReceiptKind && receipt.run === source.run && receipt.attempt === source.attempt &&
		!receipt.originalAdmission && receipt.revision === current.revision && receipt.sourceSha === current.sourceSha &&
		receipt.version === current.version && receipt.oidcReceiptSha256 === current.oidcReceiptSha256;
}

/** Recover only an opaque handle bound to the exact Agent, original 202 and idempotency key. */
export function boundTaskHandle(handle: any, proof: any, agentId: unknown, key: string): TaskHandle | undefined {
	if (!safeId(agentId) || !safeId(handle?.conversationId) || !safeId(handle.executionId) ||
		proof?.admission?.key !== key || proof.admission.lastHttpStatus !== 202 ||
		proof.admission.agentSha256 !== sha256(agentId) || proof.sample?.agentSha256 !== proof.admission.agentSha256 ||
		proof.sample.sessionSha256 !== sha256(handle.conversationId) || proof.sample.executionSha256 !== sha256(handle.executionId))
		return;
	return { conversationId: handle.conversationId, executionId: handle.executionId };
}

export function originalAdmissions(
	source: TaskRun & { tasks?: Record<string, TaskHandle> }, original: unknown,
	current: TaskRelease, agents: Partial<Record<TaskTemplate, { agentId: string }>>,
) {
	if (!matchesOriginalTaskRelease(original, source, current))
		throw new Error("TASK_ACCEPTANCE_ORIGINAL_RELEASE_MISMATCH");
	const runKey = acceptanceRunKey(source.run, source.attempt, current.revision, current.sourceSha);
	const { templates: proofs, previewNewAgent: extra } = original as {
		templates?: Record<string, any>; previewNewAgent?: any;
	};
	if (Object.hasOwn(source.tasks ?? {}, previewNewAgent) || (extra ?? proofs?.[previewNewAgent])?.admission?.lastHttpStatus === 202)
		throw new Error("TASK_ACCEPTANCE_ORIGINAL_ADMISSION_MISMATCH");
	const tasks: Record<string, TaskHandle> = {};
	for (const id of taskTemplates) {
		const task = boundTaskHandle(source.tasks?.[id], proofs?.[id], agents[id]?.agentId, runKey + "-" + id);
		if (!task) throw new Error("TASK_ACCEPTANCE_ORIGINAL_ADMISSION_MISMATCH");
		tasks[id] = task;
	}
	return { runKey, tasks };
}

export type TaskLogStorage = { current: string; legacy: string; owner: string; role: string };
type ReadOptions = {
	identity?: string; location: TaskLogStorage; kubectl: (args: string[]) => string;
	storage?: (identity: string) => string; read?: (namespace: string, name: string) => string;
};

/** Read one named Plan receipt from its protected storage, preserving the direct identity drain path. */
export function originalRunReceipt(source: TaskRun, {
	identity = "", location, kubectl,
	storage = mode => {
		const state = kubectl(["get", "namespace", location.current, "--ignore-not-found", "-o",
			'go-template={{.metadata.name}}/{{index .metadata.labels "agent-infra.agora.io/log-owner"}}/{{index .metadata.labels "agent-infra.agora.io/role"}}']).trim();
		if (!state) return "legacy";
		if (state !== [location.current, location.owner, location.role].join("/")) return "unavailable";
		if (mode === "service-account" && kubectl(["auth", "can-i", "list", "secrets", "-n", location.current]).trim() !== "yes")
			return "unavailable";
		return "ready";
	},
	read = (namespace, name) => kubectl(["-n", namespace, "get", "secret", name, "--ignore-not-found", "-o", "json"]),
}: ReadOptions): unknown {
	if (!sourceTaskRun(source)) throw new Error("TASK_ACCEPTANCE_ORIGINAL_RUN_INVALID");
	const name = `deploy-log-${source.run}-${source.attempt}-plan`;
	let state: string;
	try { state = storage(identity); } catch { throw new Error("TASK_ACCEPTANCE_LOG_STORAGE_UNAVAILABLE"); }
	if (state !== "ready" && !(state === "legacy" && !identity))
		throw new Error("TASK_ACCEPTANCE_LOG_STORAGE_UNAVAILABLE");
	try {
		let record = state === "ready" ? read(location.current, name) : "";
		if (!record && !identity) record = read(location.legacy, name);
		const encoded = record && JSON.parse(record)?.data?.["output.log.gz"];
		if (!encoded) throw new Error();
		const lines = gunzipSync(Buffer.from(encoded, "base64"), { maxOutputLength: 32 * 1024 * 1024 }).toString("utf8").split("\n");
		const receipts = lines.filter(line => line.startsWith(`{"kind":"${taskReceiptKind}",`));
		if (receipts.length !== 1) throw new Error();
		return JSON.parse(receipts[0]!);
	} catch { throw new Error("TASK_ACCEPTANCE_ORIGINAL_RECEIPT_UNAVAILABLE"); }
}

export function oidcReceiptFor(attestation: any, origin: string, subjects: any): string {
	const ownerId = subjects?.owner?.userId;
	if (attestation?.origin !== origin || !origin.startsWith("https://") || !hash.test(attestation.receiptSha256) ||
		attestation.users?.boundInDeploymentIdentities !== true || typeof ownerId !== "string" || !ownerId ||
		sha256(ownerId).slice(0, 16) !== attestation.users.owner)
		throw new Error("OIDC_ACCEPTANCE_EVIDENCE_MISMATCH");
	return attestation.receiptSha256;
}

export function deployedOidcEvidence(live: any, attestation: unknown) {
	try {
		const origin = new URL(live.publicOrigin).origin;
		const binding = live.configuration?.api?.["deployment-identities.json"];
		if (!binding || live.platformWeb?.loginMode !== "oidc") throw new Error();
		const { subjects } = JSON.parse(Buffer.from(binding, "base64").toString("utf8"));
		return { origin, oidcReceiptSha256: oidcReceiptFor(attestation, origin, subjects), ownerId: subjects.owner.userId as string };
	} catch { throw new Error("OIDC_ACCEPTANCE_EVIDENCE_MISMATCH"); }
}

type Image = { repository: string; digest: string };
export function productionTemplateImages(
	lane: { images?: { pullPrefix?: string } }, published: Record<string, Image>, live: any, publishedPrefix: string,
) {
	const prefix = lane.images?.pullPrefix;
	if (prefix === undefined) throw new Error("TASK_ACCEPTANCE_INTERNAL_REGISTRY_REQUIRED");
	if (typeof prefix !== "string" || !registryPrefix.test(prefix) || prefix === publishedPrefix)
		throw new Error("IMAGE_PULL_PREFIX_INVALID");
	const images = Object.fromEntries(Object.entries(published).map(([name, image]) => {
		if (!image.repository.startsWith(publishedPrefix + "/")) throw new Error("IMAGE_REPOSITORY_NOT_PUBLISHED");
		return [name, { ...image, repository: prefix + image.repository.slice(publishedPrefix.length) }];
	})) as Record<TaskTemplate, Image>;
	for (const id of taskTemplates) {
		const image = images[id];
		if (!image || !live.imageCaches?.images?.includes(image.repository + "@" + image.digest))
			throw new Error("TASK_ACCEPTANCE_RELEASE_IMAGE_MISMATCH");
	}
	return images;
}

export function sessionImageMatches(pods: any[], agentId: string, conversationId: string, expected: string) {
	const active = pods.filter(pod => !pod.metadata.deletionTimestamp &&
		pod.metadata.annotations?.["agent-infra.agora.io/agent-id"] === agentId &&
		pod.metadata.annotations?.["agent-infra.agora.io/session-id"] === conversationId);
	if (active.length !== 1) return false;
	const pod = active[0];
	const runtime = pod.spec?.containers?.find((container: any) => container.name === "runtime");
	const status = pod.status?.containerStatuses?.find((container: any) => container.name === "runtime");
	const image = status?.imageID?.replace(/^[a-z][a-z0-9+.-]*:\/\//u, "");
	return runtime?.image === expected && status?.ready === true && (image === expected || image === expected.split("@")[1]);
}
