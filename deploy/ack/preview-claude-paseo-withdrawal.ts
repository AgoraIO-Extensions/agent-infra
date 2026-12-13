import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { BrowserReleaseCandidateV1Schema, ClaudePaseoCandidateTargetV1Schema, claudePaseoScopeIdentityPayloadV1 } from "../../packages/contracts/src/runtime/browser-release-adoption.ts";
import { join } from "node:path";
import { restore, unpack } from "./preflight-results.ts";
import { previewRun, previewSource } from "./preview-status.ts";

const invalid = "PREVIEW_CLAUDE_PASEO_WITHDRAWAL_UNAVAILABLE";
type Client = (args: string[]) => string;
const scopeFrom = (value: any) => {
	const claudePaseo = ClaudePaseoCandidateTargetV1Schema.parse(value?.claudePaseo);
	assert(value.namespace === `agent-infra-preview-${claudePaseo.slot}` &&
		Number.isSafeInteger(value.validUntil) && value.validUntil > 0 &&
		typeof value.sha256 === "string" && /^[a-f0-9]{64}$/u.test(value.sha256) &&
		typeof value.identitySha256 === "string" && /^[a-f0-9]{64}$/u.test(value.identitySha256), invalid);
	return { namespace: String(value.namespace), claudePaseo, validUntil: Number(value.validUntil), sha256: value.sha256 as string, identitySha256: value.identitySha256 as string };
};
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const selector = "app.kubernetes.io/name=agent-infra,app.kubernetes.io/component=platform-worker";
const podIdentity = (value: any) => {
	const container = value?.status?.containerStatuses?.find((status: any) => status.name === "platform-worker");
	assert(value?.metadata?.uid && value.metadata.name && container?.containerID &&
		container.state?.running?.startedAt, invalid);
	return { uid: String(value.metadata.uid), name: String(value.metadata.name), containerId: String(container.containerID) };
};
const getWorkers = (kube: Client, namespace: string) => {
	const deployment = JSON.parse(kube(["get", "deployment", "agent-infra-worker", "-n", namespace, "-o", "json"]));
	assert(deployment.metadata?.namespace === namespace && deployment.metadata.uid &&
		deployment.spec?.replicas === 1 && deployment.spec.strategy?.type === "Recreate" &&
		deployment.metadata.generation === deployment.status?.observedGeneration, invalid);
	const pods = JSON.parse(kube(["get", "pods", "-n", namespace, "-l", selector, "-o", "json"])).items;
	assert(Array.isArray(pods) && pods.every(pod => pod.metadata?.namespace === namespace), invalid);
	return { deployment, pods };
};
const currentWorker = (kube: Client, namespace: string) => {
	const { deployment, pods } = getWorkers(kube, namespace);
	assert(deployment.status.updatedReplicas === 1 && deployment.status.readyReplicas === 1 &&
		pods.length === 1 && !pods[0].metadata.deletionTimestamp &&
		pods[0].status?.conditions?.some((condition: any) => condition.type === "Ready" && condition.status === "True"), invalid);
	const pod = pods[0];
	const replicaSet = pod.metadata.ownerReferences?.find((owner: any) => owner.controller === true);
	assert(replicaSet?.kind === "ReplicaSet" && replicaSet.name && replicaSet.uid, invalid);
	const owner = JSON.parse(kube(["get", "replicaset", replicaSet.name, "-n", namespace, "-o", "json"]));
	assert(owner.metadata?.namespace === namespace && owner.metadata.uid === replicaSet.uid &&
		owner.metadata.ownerReferences?.some((parent: any) => parent.controller === true &&
			parent.kind === "Deployment" && parent.uid === deployment.metadata.uid), invalid);
	return { pod, deploymentUid: String(deployment.metadata.uid), replicaSet: { name: String(replicaSet.name), uid: String(replicaSet.uid) } };
};
export function readPendingClaudePaseoWithdrawal(namespace: string, kube: Client) {
	const result = kube(["get", "secret", "preview-slot-status", "-n", namespace, "--ignore-not-found", "-o", "json"]);
	if (!result) return undefined;
	const marker = JSON.parse(result);
	assert(marker.metadata?.name === "preview-slot-status" && marker.metadata.namespace === namespace, invalid);
	const encoded = marker.data?.claudePaseoWithdrawal;
	return encoded ? parseClaudePaseoWithdrawal(Buffer.from(encoded, "base64").toString("utf8")) : undefined;
}
export function parseClaudePaseoWithdrawal(raw: string) {
	const value = JSON.parse(raw);
	const scope = scopeFrom(value.scope);
	const writer = previewRun(value.writer?.runId, value.writer?.attempt);
	const installationWriter = value.installationWriter && previewRun(value.installationWriter.runId, value.installationWriter.attempt);
	const target = previewSource(value.target?.branch, value.target?.sourceSha);
	assert(Number.isSafeInteger(value.priorRevision) && value.priorRevision >= 1 &&
		value.revision === value.priorRevision + 1 && value.deploymentUid &&
		value.worker?.uid && value.worker.name && value.worker.containerId && value.replicaSet?.uid && value.replicaSet.name &&
		typeof value.archive === "string" && value.archive.length > 0 &&
		typeof value.manifestSha256 === "string" && /^[a-f0-9]{64}$/u.test(value.manifestSha256) &&
		(value.exit === undefined || typeof value.exit === "string" && Number.isFinite(Date.parse(value.exit))) &&
		(value.hostSet === undefined || value.exit && /^[a-f0-9]{64}$/u.test(value.hostSet)), invalid);
	return { scope, writer, ...(installationWriter ? { installationWriter } : {}), target, priorRevision: Number(value.priorRevision), revision: Number(value.revision),
		deploymentUid: String(value.deploymentUid), worker: value.worker as {uid: string; name: string; containerId: string},
		archive: value.archive as string, manifestSha256: value.manifestSha256 as string,
		replicaSet: value.replicaSet as {uid: string; name: string}, exit: value.exit as string | undefined, hostSet: value.hostSet as string | undefined };
}
export type ClaudePaseoWithdrawal = ReturnType<typeof parseClaudePaseoWithdrawal>;

export function readInstalledClaudePaseoScope(current: any) {
	const encoded = current?.configuration?.worker?.["browser-conformance-candidate.json"];
	if (!encoded) return undefined;
	const bytes = Buffer.from(encoded, "base64");
	const candidate = BrowserReleaseCandidateV1Schema.parse(JSON.parse(bytes.toString("utf8")));
	return candidate.claudePaseo ? { bytes, candidate } : undefined;
}

export function captureClaudePaseoWithdrawal(input: {
	current: any; namespace: string; namespaceUid: string; priorRevision: number;
	branch: string; sourceSha: string; writer: {runId: string; attempt: string}; kube: Client;
	archive: string; manifestSha256: string;
}) {
	const installed = readInstalledClaudePaseoScope(input.current);
	assert(installed?.candidate.claudePaseo, invalid);
	const { candidate, bytes } = installed;
	const { claudePaseo, ...scope } = candidate;
	assert(claudePaseo, invalid);
	assert(candidate.namespace === input.namespace && candidate.claudePaseo?.namespaceUid === input.namespaceUid, invalid);
	const { pod, deploymentUid, replicaSet } = currentWorker(input.kube, input.namespace);
	const digest = input.kube(["exec", "-n", input.namespace, pod.metadata.name, "-c", "platform-worker", "--",
		"node", "-e", "const fs=require('node:fs');process.stdout.write(require('node:crypto').createHash('sha256').update(fs.readFileSync('/var/run/agent-infra/deployment/browser-conformance-candidate.json')).digest('hex'))"]);
	assert(digest === sha256(bytes), invalid);
	return parseClaudePaseoWithdrawal(JSON.stringify({
		scope: { namespace: scope.namespace, claudePaseo, validUntil: scope.validUntil, sha256: digest,
			identitySha256: sha256(claudePaseoScopeIdentityPayloadV1(claudePaseo, scope)) },
		writer: input.writer,
		target: { branch: input.branch, sourceSha: input.sourceSha }, priorRevision: input.priorRevision,
		revision: input.priorRevision + 1, archive: input.archive, manifestSha256: input.manifestSha256, deploymentUid, worker: podIdentity(pod), replicaSet }));
}

export function restoreClaudePaseoWithdrawalArchive(laneRoot: string, slot: string, sourceSha: string, archive: string) {
	const [snapshot, ...others] = unpack(archive);
	assert(snapshot && others.length === 0 && snapshot.source === sourceSha, invalid);
	restore(join(laneRoot, ".secrets", slot), sourceSha, true, snapshot);
}

function signerFinishedAt(record: ClaudePaseoWithdrawal, uid: string, phase: string, container: string, finishedAt: string) {
	return uid === record.worker.uid && (phase === "Failed" || phase === "Succeeded") &&
		container === record.worker.containerId && finishedAt && Number.isFinite(Date.parse(finishedAt))
		? finishedAt : undefined;
}

export function readClaudePaseoSignerExit(record: ClaudePaseoWithdrawal, kube: Client) {
	const { namespace } = record.scope;
	const { name } = record.worker;
	const output = kube(["get", "pod", name, "-n", namespace, "--ignore-not-found", "-o", "json"]);
	if (!output) return undefined;
	const pod = JSON.parse(output);
	assert(pod.metadata?.name === name && pod.metadata.namespace === namespace, invalid);
	const status = pod.status?.containerStatuses?.find((value: any) => value.name === "platform-worker");
	return signerFinishedAt(record, pod.metadata.uid, pod.status?.phase,
		status?.state?.terminated?.containerID, status?.state?.terminated?.finishedAt);
}

// kubelet reports the actual container exit before the controller removes its Pod.
export function watchClaudePaseoSignerExit(record: ClaudePaseoWithdrawal, kubeconfig: string, env: NodeJS.ProcessEnv) {
	const path = 'jsonpath={.metadata.uid}{"\\t"}{.status.phase}{"\\t"}{.status.containerStatuses[?(@.name=="platform-worker")].state.terminated.containerID}{"\\t"}{.status.containerStatuses[?(@.name=="platform-worker")].state.terminated.finishedAt}{"\\n"}';
	const child = spawn("kubectl", ["--kubeconfig", kubeconfig, "get", "pod", record.worker.name,
		"-n", record.scope.namespace, "--watch", "--request-timeout=47m", "-o", path],
		{ env, stdio: ["ignore", "pipe", "ignore"] });
	const result = new Promise<string | undefined>(resolve => {
		let partial = "";
		child.stdout.setEncoding("utf8").on("data", (data: string) => {
			partial += data;
			const lines = partial.split("\n");
			partial = lines.pop() ?? "";
			for (const line of lines) {
				const [uid = "", phase = "", container = "", finishedAt = ""] = line.split("\t");
				const exit = signerFinishedAt(record, uid, phase, container, finishedAt);
				if (exit) {
					resolve(exit);
					child.kill();
					break;
				}
			}
		});
		child.on("error", () => resolve(undefined));
		child.on("close", () => resolve(undefined));
	});
	return { result, stop: () => child.kill() };
}

const readHostSet = `
const [record,state] = process.argv.slice(1);
const { existsSync } = await import("node:fs");
const deploymentPath = "/var/run/agent-infra/deployment/";
if (["browser-conformance-candidate.json", "claude-paseo-candidate-binding.json"]
	.some(name => existsSync(deploymentPath + name))) throw Error("CLAUDE_PASEO_WITHDRAWAL_UNAVAILABLE");
const entry=await import(process.env.PLATFORM_WORKER_DEPLOYMENT_MODULE);
const fact=JSON.parse(record);
console.log(JSON.stringify(await entry.verifyClaudePaseoWithdrawalV1(fact.target,fact.scope,state||undefined,AbortSignal.timeout(60000))));
process.exit(0);`;

export function readClaudePaseoWithdrawalHosts(record: ClaudePaseoWithdrawal, kube: Client, verify: boolean) {
	assert(record.exit, invalid);
	const { namespace, claudePaseo: target, validUntil, identitySha256 } = record.scope;
	const { pod, deploymentUid } = currentWorker(kube, namespace);
	const replacement = podIdentity(pod);
	assert(deploymentUid === record.deploymentUid && replacement.uid !== record.worker.uid, invalid);
	const old = JSON.parse(kube(["get", "replicaset", record.replicaSet.name, "-n", namespace, "-o", "json"]));
	assert(old.metadata?.uid === record.replicaSet.uid && old.metadata.namespace === namespace &&
		old.metadata.ownerReferences?.some((owner: any) => owner.controller === true && owner.uid === deploymentUid) &&
		old.spec?.replicas === 0 && (old.status?.replicas ?? 0) === 0 &&
		old.metadata.generation === old.status?.observedGeneration, invalid);
	const result = JSON.parse(kube(["exec", "-n", namespace, pod.metadata.name, "-c", "platform-worker", "--",
		"node", "--input-type=module", "-e", readHostSet, JSON.stringify({ target, scope: { sha256: identitySha256, validUntil } }), verify ? record.hostSet ?? "-" : ""]));
	assert(/^[a-f0-9]{64}$/u.test(result.sha256) && Number.isSafeInteger(result.checked) && result.checked >= 0 &&
		(!verify || result.sha256 === record.hostSet), invalid);
	const live = podIdentity(currentWorker(kube, namespace).pod);
	assert(live.uid === replacement.uid && live.containerId === replacement.containerId, invalid);
	return result.sha256 as string;
}
