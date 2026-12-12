import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

export const approvedAgentVolumeBatch = {
	reference: "4985",
	count: 84,
	sha256: "0fcb1ae75d058c1ddede6f601a314eacd0bd5988844535c8673835e6b4764ed9",
} as const;

type Target = {
	agentId: string;
	namespace: string;
	name: string;
	uid: string;
	resourceVersion: string;
};
type Inspection = { journal: "started" | "completed" | null; pvc: Target | null };
type Mode = "dry-run" | "inspect" | "execute";
export type AgentVolumeCli = (mode: Mode, input: string[] | Target) => Promise<unknown> | unknown;
const outcomes = ["pending", "retained", "changed", "unknown", "reconcilable", "completed"] as const;
type Outcome = (typeof outcomes)[number];

export function agentVolumeDigest(text: string) {
	return createHash("sha256").update(text).digest("hex");
}

function isTarget(value: unknown): value is Target {
	if (!value || typeof value !== "object" || Object.keys(value).length !== 5) return false;
	const { agentId, namespace, name, uid, resourceVersion } = value as Target;
	return namespace === "agent-infra" && typeof name === "string" &&
		/^agent-[a-f0-9]{32}-data$/u.test(name) &&
		[agentId, uid, resourceVersion].every((part) => typeof part === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/u.test(part));
}

export function readApprovedAgentVolumes(raw: string, approval: { count: number; sha256: string }) {
	try {
		if (agentVolumeDigest(raw) !== approval.sha256) throw new Error();
		const { schemaVersion, mode, result } = JSON.parse(raw);
		if (
			schemaVersion !== 1 || mode !== "dry-run" || !Array.isArray(result) ||
			result.length !== approval.count || !result.every(isTarget) ||
			(["agentId", "name", "uid"] as const).some((field) => new Set(result.map((target) => target[field])).size !== result.length)
		) throw new Error();
		return result as Target[];
	} catch {
		throw new Error("AGENT_VOLUME_APPROVAL_INVALID");
	}
}

function isInspection(value: unknown): value is Inspection {
	if (!value || typeof value !== "object") return false;
	const { journal, pvc } = value as Inspection;
	return (journal === "started" || journal === "completed" || journal === null) &&
		(pvc === null || isTarget(pvc));
}

async function read(cli: AgentVolumeCli, target: Target) {
	try {
		const state = await cli("inspect", target);
		if (isInspection(state)) return state;
	} catch {
		// No evidence that this target is safe to touch.
	}
	return undefined;
}

function inspectedOutcome(target: Target, state: Inspection | undefined): Outcome | undefined {
	if (!state) return "unknown";
	if (state.pvc && !isDeepStrictEqual(state.pvc, target)) return "changed";
	if (state.journal === "completed") return state.pvc ? "unknown" : "completed";
	if (state.journal === "started") return state.pvc ? "unknown" : "reconcilable";
	return state.pvc ? undefined : "changed";
}

async function targetOutcome(target: Target, cli: AgentVolumeCli): Promise<Outcome> {
	const observed = inspectedOutcome(target, await read(cli, target));
	if (observed) return observed;
	try {
		const candidates = await cli("dry-run", [target.agentId]);
		if (!Array.isArray(candidates)) return "unknown";
		if (candidates.length === 0)
			return inspectedOutcome(target, await read(cli, target)) ?? "retained";
		if (candidates.length !== 1 || !isTarget(candidates[0]) || candidates[0].agentId !== target.agentId)
			return "unknown";
		return isDeepStrictEqual(candidates[0], target) ? "pending" : "changed";
	} catch {
		return "unknown";
	}
}

async function executeTarget(target: Target, cli: AgentVolumeCli): Promise<Outcome> {
	let refusal: string | undefined;
	try {
		await cli("execute", target);
	} catch (error) {
		// The pinned core throws these refusal codes as bare Errors before calling remove.
		if (error instanceof Error && Object.getPrototypeOf(error) === Error.prototype) refusal = error.message;
	}
	const result = await read(cli, target);
	if (result?.journal === "completed" && result.pvc === null) return "completed";
	if ((result?.journal === null || result?.journal === "started") &&
		(refusal === "AGENT_VOLUME_NOT_ELIGIBLE" || refusal === "AGENT_VOLUME_IDENTITY_CONFLICT")) {
		if (!isDeepStrictEqual(result.pvc, target)) return "changed";
		if (refusal === "AGENT_VOLUME_NOT_ELIGIBLE") return "retained";
	}
	// A request may have reached the provider. Only inspect the original operation.
	return "unknown";
}

async function checkBatch(targets: Target[], cli: AgentVolumeCli, beforeWrite?: () => void) {
	const counts = Object.fromEntries(outcomes.map((outcome) => [outcome, 0])) as Record<Outcome, number>;
	let checkedWrite = false;
	for (const target of targets) {
		let outcome = await targetOutcome(target, cli);
		if (beforeWrite && (outcome === "pending" || outcome === "reconcilable")) {
			if (!checkedWrite) {
				beforeWrite();
				checkedWrite = true;
			}
			outcome = await executeTarget(target, cli);
		}
		counts[outcome]++;
	}
	return counts;
}

export function requireAgentVolumeOutcome(command: string, phase: "plan" | "apply", counts: Record<Outcome, number>) {
	// Apply preflight has already bound the original approved Plan. The writer can still reconcile independent targets.
	if (counts.unknown > 0 && !(command === "agent-volume-apply" && phase === "plan"))
		throw new Error("AGENT_VOLUME_OUTCOME_UNKNOWN");
	if (command === "agent-volume-plan" && counts.changed + counts.retained > 0)
		throw new Error("AGENT_VOLUME_APPROVED_TARGET_CHANGED");
}

export function inspectApprovedAgentVolumes(targets: Target[], cli: AgentVolumeCli) {
	return checkBatch(targets, cli);
}

export function applyApprovedAgentVolumes(targets: Target[], cli: AgentVolumeCli, beforeWrite: () => void) {
	return checkBatch(targets, cli, beforeWrite);
}

export type AgentVolumeCounts = Record<Outcome, number>;
export type AgentVolumeReclamation = { approvedSha256: string; policySha256: string; planSha256: string; counts: AgentVolumeCounts };
export const agentVolumeReceiptFile = "agent-volume-receipt.json";
export const agentVolumePlanArtifact = (attempt: number) => `agent-volume-plan-receipt-${attempt}`;

/** Spec §10.3 「源码传输」: the dispatch commit only needs to be in protected main's history, not at its tip. */
export function dispatchOnProtectedMain(reader: { json(path: string): any }, executorSha: string): boolean {
	return ["ahead", "identical"].includes(reader.json(`compare/${executorSha}...main`)?.status);
}

/** The public receipt names only the stage, the three digests and the outcome counts (workflow Spec §10.3.5). */
export function agentVolumePublicReceipt(command: string, phase: "plan" | "apply", passed: boolean, reclamation?: AgentVolumeReclamation) {
	const step = phase === "apply" ? "apply" :
		command === "agent-volume-status" ? "status" : command === "agent-volume-apply" ? "apply-preflight" : "plan";
	const result = passed ? "completed" : reclamation ? "incomplete" : "refused";
	return {
		stage: `${step}-${result}`,
		...(reclamation && {
			approvedSha256: reclamation.approvedSha256,
			policySha256: reclamation.policySha256,
			planSha256: reclamation.planSha256,
			counts: { ...reclamation.counts },
		}),
	};
}

export function agentVolumeSummary(receipt: ReturnType<typeof agentVolumePublicReceipt>) {
	const lines = [`## Agent volume reclamation: ${receipt.stage}`];
	if (receipt.counts) lines.push("",
		`- Approved list SHA-256: ${receipt.approvedSha256}`,
		`- Retention policy SHA-256: ${receipt.policySha256}`,
		`- Plan SHA-256: ${receipt.planSha256}`,
		`- Counts: ${Object.entries(receipt.counts).map(([outcome, count]) => `${outcome}: ${count}`).join(", ")}`);
	return lines.join("\n") + "\n";
}

const repository = "AgoraIO-Extensions/agent-infra";
export const agentVolumeWorkflowPath = ".github/workflows/maintain-agent-volumes.yml";
const sha40 = /^[a-f0-9]{40}$/u;

export function requireAgentVolumeExecutor(env: NodeJS.ProcessEnv) {
	const executorSha = env.GITHUB_SHA ?? "";
	const run = env.GITHUB_RUN_ID ?? "";
	const repositoryId = Number(env.GITHUB_REPOSITORY_ID);
	if (
		env.GITHUB_REPOSITORY !== repository ||
		env.GITHUB_REF !== "refs/heads/main" || env.GITHUB_REF_PROTECTED !== "true" ||
		env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
		env.GITHUB_WORKFLOW_REF !== `${repository}/${agentVolumeWorkflowPath}@refs/heads/main` ||
		!sha40.test(executorSha) || !/^[1-9]\d{0,14}$/u.test(run) || env.GITHUB_RUN_ATTEMPT !== "1" ||
		!Number.isSafeInteger(repositoryId) || repositoryId <= 0 ||
		!/^[1-9]\d{0,19}$/u.test(env.GITHUB_REPOSITORY_OWNER_ID ?? "")
	) throw new Error("AGENT_VOLUME_EXECUTOR_UNCONFIRMED");
	return { executorSha, run, repositoryId, ownerId: env.GITHUB_REPOSITORY_OWNER_ID };
}

export function requireAgentVolumePlan(
	reference: { run: number; attempt: number; artifact: number; digest: string },
	native: Record<string, unknown>,
	artifact: {
		id: number;
		digest: string;
		run?: Record<string, unknown>;
		text: string;
	} | undefined,
	expected: { workflowId: number; repositoryId: number; executorSha: string; policySha256: string; planSha256: string },
) {
	const { workflowId, repositoryId, executorSha, policySha256, planSha256 } = expected;
	try {
		if (
			reference.attempt !== 1 ||
			native?.id !== reference.run || native.run_attempt !== reference.attempt ||
			native.status !== "completed" || native.conclusion !== "success" ||
			native.workflow_id !== workflowId || native.head_sha !== executorSha ||
			native.head_branch !== "main" || native.event !== "workflow_dispatch" ||
			artifact?.id !== reference.artifact || artifact.digest !== reference.digest ||
			artifact.run?.id !== reference.run || artifact.run.head_sha !== executorSha ||
			artifact.run.head_branch !== "main" || artifact.run.repository_id !== repositoryId ||
			artifact.run.head_repository_id !== repositoryId
		) throw new Error();
		const receipt = JSON.parse(artifact.text);
		if (
			receipt.stage !== "plan-completed" || receipt.approvedSha256 !== approvedAgentVolumeBatch.sha256 ||
			receipt.policySha256 !== policySha256 || receipt.planSha256 !== planSha256
		) throw new Error();
	} catch {
		throw new Error("AGENT_VOLUME_PLAN_UNVERIFIED");
	}
}

export const agentVolumeMaterialKey = "agent-volume-reclamation-4985.json";
export const agentVolumeCliSource = "08624aa2e72ccf71ddad75860a00ca1e6361a46a";
export const approvedPolicySha256 = "070abbd967c1805ab5ea31d72cd90422bf186bfdab16060e13ce4af273ab0bf3";
const namespace = "agent-infra";
const postgresHost = "agent-infra-postgres";
const postgresPod = postgresHost + "-0";
const uid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

export function readAgentVolumeMaterial(raw: string | undefined) {
	try {
		if (!raw || Buffer.byteLength(raw) > 128 * 1024) throw new Error();
		const { schemaVersion, namespaceUid, approvedReceipt, policyJson } = JSON.parse(raw);
		if (
			schemaVersion !== 1 || typeof namespaceUid !== "string" || !uid.test(namespaceUid) ||
			typeof approvedReceipt !== "string" || typeof policyJson !== "string"
		) throw new Error();
		const policySha256 = agentVolumeDigest(policyJson);
		if (policySha256 !== approvedPolicySha256) throw new Error();
		const policy = JSON.parse(policyJson);
		if (policy.namespace !== namespace || typeof policy.namespaceRef !== "string" || !policy.namespaceRef ||
			!Array.isArray(policy.retainedAgentIds)) throw new Error();
		const targets = readApprovedAgentVolumes(approvedReceipt, approvedAgentVolumeBatch);
		return { namespaceUid, policy, targets, approvedSha256: approvedAgentVolumeBatch.sha256, policySha256 };
	} catch {
		throw new Error("AGENT_VOLUME_MATERIAL_INVALID");
	}
}

export function readAgentVolumeInstallation(kube: (args: string[]) => string, namespaceUid: string) {
	try {
		const get = (kind: string, name: string) => JSON.parse(kube(["-n", namespace, "get", kind, name, "-o", "json"]));
		const ns = get("namespace", namespace);
		const pg = get("statefulset", postgresHost);
		const pod = get("pod", postgresPod);
		const worker = get("deployment", "agent-infra-worker");
		const container = worker.spec?.template?.spec?.containers?.find(({ name }: { name: string }) => name === "platform-worker");
		const secret = container?.env?.filter(({ name }: { name: string }) => name === "PLATFORM_DATABASE_URL");
		const secretRef = secret?.[0]?.valueFrom?.secretKeyRef;
		if (
			ns.metadata?.uid !== namespaceUid || ns.metadata?.deletionTimestamp ||
			pg.metadata?.namespace !== namespace || !uid.test(pg.metadata?.uid ?? "") || pg.metadata?.deletionTimestamp ||
			pod.metadata?.namespace !== namespace || !uid.test(pod.metadata?.uid ?? "") || pod.metadata?.deletionTimestamp ||
			!pod.metadata?.ownerReferences?.some((owner: Record<string, unknown>) =>
				owner.controller === true && owner.kind === "StatefulSet" && owner.name === postgresHost && owner.uid === pg.metadata.uid) ||
			!pod.status?.conditions?.some(({ type, status }: {type: string; status: string}) => type === "Ready" && status === "True") ||
			worker.metadata?.namespace !== namespace || !uid.test(worker.metadata?.uid ?? "") || worker.metadata?.deletionTimestamp ||
			worker.spec?.template?.spec?.serviceAccountName !== "agent-infra-worker" ||
			secret?.length !== 1 || secret[0].value !== undefined || secretRef?.key !== "url" ||
			secretRef.optional === true || typeof secretRef.name !== "string" ||
			!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/u.test(secretRef.name)
		) throw new Error();
		const [secretUid, resourceVersion, encoded, ...extra] = kube([
			"-n", namespace, "get", "secret", secretRef.name, "-o",
			'jsonpath={.metadata.uid}{"\\n"}{.metadata.resourceVersion}{"\\n"}{.data.url}',
		]).split("\n");
		if (extra.length || !uid.test(secretUid ?? "") || !/^[0-9]+$/u.test(resourceVersion ?? "") || !encoded)
			throw new Error();
		const databaseUrl = Buffer.from(encoded, "base64").toString("utf8");
		const connection = new URL(databaseUrl);
		const transport = [...connection.searchParams];
		const sslMode = connection.searchParams.get("sslmode");
		if (transport.length > 1 || (transport.length === 1 && !["disable", "require", "verify-full"].includes(sslMode ?? "")))
			throw new Error();
		if (
			!["postgres:", "postgresql:"].includes(connection.protocol) ||
			![postgresHost, `${postgresHost}.${namespace}`, `${postgresHost}.${namespace}.svc`, `${postgresHost}.${namespace}.svc.cluster.local`].includes(connection.hostname) ||
			!["", "5432"].includes(connection.port) || connection.pathname !== "/agent_infra_platform" ||
			!/^[a-zA-Z_][a-zA-Z0-9_.-]{0,62}$/u.test(decodeURIComponent(connection.username)) ||
			!connection.password || decodeURIComponent(connection.password).includes("\0") || connection.hash
		) throw new Error();
		return {
			binding: [namespaceUid, pg.metadata.uid, pod.metadata.uid, worker.metadata.uid, secretUid, resourceVersion],
			databaseUrl,
			ssl: sslMode === "verify-full"
				? { servername: connection.hostname, rejectUnauthorized: true }
				: sslMode === "require" ? "require" as const : false,
			postgresPod,
		};
	} catch {
		throw new Error("AGENT_VOLUME_INSTALLATION_UNVERIFIED");
	}
}
