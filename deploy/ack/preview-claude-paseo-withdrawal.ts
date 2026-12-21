import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { BrowserReleaseCandidateV1Schema, ClaudePaseoCandidateTargetV1Schema, claudePaseoScopeIdentityPayloadV1 } from "../../packages/contracts/src/runtime/browser-release-adoption.ts";
import { PaseoStdioCandidateTargetV1Schema } from "../../packages/contracts/src/runtime/paseo-stdio-candidate.ts";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { paseoStdioBindingFile, restore, unpack } from "./preflight-results.ts";
import { previewRun, previewSource } from "./preview-status.ts";

const invalid = "PREVIEW_CLAUDE_PASEO_WITHDRAWAL_UNAVAILABLE";
type Client = (args: string[]) => string;
const hashPattern = /^[a-f0-9]{64}$/u;
const scopeFrom = (value: any) => {
	const claudePaseo = value?.claudePaseo && ClaudePaseoCandidateTargetV1Schema.parse(value.claudePaseo);
	const paseoStdio = value?.paseoStdio && PaseoStdioCandidateTargetV1Schema.parse(value.paseoStdio);
	const target = paseoStdio ?? claudePaseo;
	assert(target && value.namespace === `agent-infra-preview-${target.slot}` &&
		Number.isSafeInteger(value.validUntil) && value.validUntil > 0 &&
		typeof value.sha256 === "string" && hashPattern.test(value.sha256) &&
		typeof value.identitySha256 === "string" && hashPattern.test(value.identitySha256), invalid);
	if (paseoStdio) {
		assert(paseoStdio.slot === "p3" && (paseoStdio.provider === "claude") === Boolean(claudePaseo) &&
			typeof value.stdioBindingSha256 === "string" && hashPattern.test(value.stdioBindingSha256) &&
			(!claudePaseo || (claudePaseo.namespaceUid === paseoStdio.namespaceUid &&
				claudePaseo.installationId === paseoStdio.installationId && claudePaseo.agentId === paseoStdio.agentId &&
				claudePaseo.imageDigest === paseoStdio.imageDigest &&
				claudePaseo.configurationRevision === paseoStdio.configurationRevision &&
				typeof value.browserIdentitySha256 === "string" && hashPattern.test(value.browserIdentitySha256) &&
				value.browserIdentitySha256 === paseoStdio.browserScopeSha256)), invalid);
	}
	return { namespace: String(value.namespace), validUntil: Number(value.validUntil), sha256: value.sha256 as string,
		identitySha256: value.identitySha256 as string, ...(claudePaseo && { claudePaseo }),
		...(paseoStdio && { paseoStdio, stdioBindingSha256: value.stdioBindingSha256 as string,
			...(claudePaseo && { browserIdentitySha256: value.browserIdentitySha256 as string }) }) };
};

export function withdrawalNamespaceUid(scope: ReturnType<typeof scopeFrom>) {
	return (scope.paseoStdio ?? scope.claudePaseo)?.namespaceUid;
}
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
	archive: string; manifestSha256: string; scope?: ClaudePaseoWithdrawal["scope"];
}) {
	const installed = readInstalledClaudePaseoScope(input.current);
	const { pod, deploymentUid, replicaSet } = currentWorker(input.kube, input.namespace);
	const hashMounted = (name: string) => input.kube(["exec", "-n", input.namespace, pod.metadata.name, "-c", "platform-worker", "--",
		"node", "-e", "const fs=require('node:fs');process.stdout.write(require('node:crypto').createHash('sha256').update(fs.readFileSync('/var/run/agent-infra/deployment/' + process.argv[1])).digest('hex'))", name]);
	let scope = input.scope;
	const claudePaseo = installed?.candidate.claudePaseo;
	if (claudePaseo && installed) {
		const { claudePaseo: _target, ...browserScope } = installed.candidate;
		const digest = hashMounted("browser-conformance-candidate.json");
		assert(digest === sha256(installed.bytes), invalid);
		const identitySha256 = sha256(claudePaseoScopeIdentityPayloadV1(claudePaseo, browserScope));
		if (scope) assert(scope.sha256 === digest && scope.browserIdentitySha256 === identitySha256, invalid);
		else scope = scopeFrom({ namespace: browserScope.namespace, claudePaseo, validUntil: browserScope.validUntil,
			sha256: digest, identitySha256 });
	}
	assert(scope && scope.namespace === input.namespace && withdrawalNamespaceUid(scope) === input.namespaceUid, invalid);
	if (scope.paseoStdio) {
		const encoded = input.current?.configuration?.worker?.[paseoStdioBindingFile];
		assert(typeof encoded === "string" && encoded === input.current?.configuration?.api?.[paseoStdioBindingFile] &&
			sha256(Buffer.from(encoded, "base64")) === scope.stdioBindingSha256 &&
			hashMounted(paseoStdioBindingFile) === scope.stdioBindingSha256 &&
			Boolean(claudePaseo) === Boolean(scope.claudePaseo), invalid);
	}
	return parseClaudePaseoWithdrawal(JSON.stringify({
		scope,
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
const [record,state,kind] = process.argv.slice(1);
const { existsSync } = await import("node:fs");
const deploymentPath = "/var/run/agent-infra/deployment/";
const invalid = "PREVIEW_CANDIDATE_WITHDRAWAL_UNAVAILABLE";
if (["browser-conformance-candidate.json", "claude-paseo-candidate-binding.json", "paseo-stdio-candidate-binding.json"]
	.some(name => existsSync(deploymentPath + name))) throw new Error(invalid);
const entry=await import(process.env.PLATFORM_WORKER_DEPLOYMENT_MODULE);
const fact=JSON.parse(record);
const result = kind === "paseo-stdio"
	? await entry.verifyPaseoStdioWithdrawalV1(fact.paseoStdio, {sha256:fact.identitySha256,validUntil:fact.validUntil}, state||undefined, AbortSignal.timeout(50000))
	: await entry.verifyClaudePaseoWithdrawalV1(fact.claudePaseo, {sha256:fact.browserIdentitySha256??fact.identitySha256,validUntil:fact.validUntil}, state||undefined, AbortSignal.timeout(50000));
console.log(JSON.stringify(result));
process.exit(0);`;

export function readClaudePaseoWithdrawalHosts(record: ClaudePaseoWithdrawal, kube: Client, verify: boolean) {
	assert(record.exit, invalid);
	const { namespace } = record.scope;
	const { pod, deploymentUid } = currentWorker(kube, namespace);
	const replacement = podIdentity(pod);
	assert(deploymentUid === record.deploymentUid && replacement.uid !== record.worker.uid, invalid);
	const old = JSON.parse(kube(["get", "replicaset", record.replicaSet.name, "-n", namespace, "-o", "json"]));
	assert(old.metadata?.uid === record.replicaSet.uid && old.metadata.namespace === namespace &&
		old.metadata.ownerReferences?.some((owner: any) => owner.controller === true && owner.uid === deploymentUid) &&
		old.spec?.replicas === 0 && (old.status?.replicas ?? 0) === 0 &&
		old.metadata.generation === old.status?.observedGeneration, invalid);
	const read = (kind: "paseo-stdio" | "claude-paseo", expected?: string) => {
		const result = JSON.parse(kube(["exec", "-n", namespace, pod.metadata.name, "-c", "platform-worker", "--",
			"node", "--input-type=module", "-e", readHostSet, JSON.stringify(record.scope), expected ?? "", kind]));
		assert(hashPattern.test(result?.sha256) && Number.isSafeInteger(result.checked) && result.checked >= 0 &&
			(expected === undefined || result.sha256 === expected), invalid);
		return { sha256: result.sha256 as string, checked: result.checked as number };
	};
	assert(!verify || record.hostSet, invalid);
	let digest: string;
	if (record.scope.paseoStdio && record.scope.claudePaseo) {
		const stdio = read("paseo-stdio");
		const browser = read("claude-paseo");
		digest = sha256(JSON.stringify([stdio, browser]));
		if (verify) {
			assert(digest === record.hostSet, invalid);
			assert(isDeepStrictEqual(read("paseo-stdio", stdio.sha256), stdio) &&
				isDeepStrictEqual(read("claude-paseo", browser.sha256), browser), invalid);
		}
	} else digest = read(record.scope.paseoStdio ? "paseo-stdio" : "claude-paseo", verify ? record.hostSet : undefined).sha256;
	const live = podIdentity(currentWorker(kube, namespace).pod);
	assert(live.uid === replacement.uid && live.containerId === replacement.containerId, invalid);
	return digest;
}
