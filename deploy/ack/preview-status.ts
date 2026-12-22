import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parsePreviewCandidateAdoptionReceiptV1, previewCandidateAdoptionReceiptKey } from "../../packages/model-catalog/src/preview-candidate-adoption.ts";
import { oidcKubeconfig } from "./github-oidc-credential.ts";

import { previewDeployments, reviewPreviewAccess } from "./preview-access.ts";

import { matchesInstalledPreviewSlot, previewNamespace, previewSlot } from "./preview-slot.ts";
const secretName = "preview-slot-status";

type ObjectMetadata = { name?: string; namespace?: string; uid?: string; resourceVersion?: string; creationTimestamp?: string; deletionTimestamp?: string; labels?: Record<string, string>; annotations?: Record<string, string>; generation?: number };
type Resource = { metadata: ObjectMetadata; data?: Record<string, string>; spec?: { replicas?: number }; status?: { readyReplicas?: number; observedGeneration?: number } };

export function previewSource(branch: unknown, sourceSha: unknown): { branch: string; sourceSha: string } {
	if (typeof branch !== "string" || !branch || typeof sourceSha !== "string" || !/^[a-f0-9]{40}$/u.test(sourceSha) ||
		spawnSync("git", ["check-ref-format", "refs/heads/" + branch], { stdio: "ignore" }).status !== 0)
		throw new Error("PREVIEW_SOURCE_INVALID");
	return { branch, sourceSha };
}

export function previewRun(runId: unknown, attempt: unknown): { runId: string; attempt: string } {
	if (typeof runId !== "string" || typeof attempt !== "string" || !/^[1-9]\d{0,15}$/u.test(runId) || !/^[1-9]\d{0,8}$/u.test(attempt))
		throw new Error("PREVIEW_RUN_INVALID");
	return { runId, attempt };
}

export function main(phase: string, env: NodeJS.ProcessEnv) {
	const slot = previewSlot(env.PREVIEW_SLOT);
	const namespace = previewNamespace(slot);
	const audience = env.KUBERNETES_OIDC_AUDIENCE;
	if ((phase !== "status" && phase !== "access") || !audience || !/^[\w.:-]{1,128}$/u.test(audience) || !env.RUNNER_TEMP)
		throw new Error("PREVIEW_STATUS_CONFIGURATION_INVALID");
	const dir = mkdtempSync(join(env.RUNNER_TEMP, "preview-status-"));
	const config = join(dir, "kubeconfig");
	try {
		writeFileSync(config, oidcKubeconfig(audience, fileURLToPath(new URL("./github-oidc-credential.ts", import.meta.url)), "/etc/agent-infra/kube-ca/ca.crt"), { mode: 0o600 });
		if (phase === "access") return reviewPreviewAccess(config, env, slot);
		function get(...args: string[]): Resource | undefined {
			const result = spawnSync("kubectl", ["--kubeconfig", config, "--request-timeout=15s", "get", ...args], { env, timeout: 60_000, encoding: "utf8" });
			if (result.status !== 0) throw new Error();
			return result.stdout.trim() ? JSON.parse(result.stdout) : undefined;
		}
		const readNamespace = () => {
			const object = get("namespace", namespace, "--ignore-not-found", "-o", "json");
			if (object && !object.metadata) throw new Error();
			return object?.metadata;
		};
		const current = readNamespace();
		if (current === undefined) return { slot, state: "empty" };
		if (current.name !== namespace || !current.uid || current.labels?.["agent-infra.agora.io/environment"] !== slot) throw new Error();
		if (current.deletionTimestamp) return { slot, state: "terminating" };
		const namespacePhase = current.labels["agent-infra.agora.io/preview-status"];
		if (namespacePhase !== "ready") {
			const prepared = /^[a-f0-9]{40}$/u.test(current.annotations?.[`agent-infra.agora.io/${slot}-prepared-source`] ?? "") &&
				!current.annotations?.[`agent-infra.agora.io/${slot}-bootstrap-attempt`];
			return { slot, state: "incomplete", ...(namespacePhase === "initializing" && prepared ? {
				namespacePrepared: true,
				...(current.annotations?.[`agent-infra.agora.io/${slot}-previous-uid`] ? { replacementPrepared: true } : {}),
			} : {}) };
		}
		function namespaceTransition(): "terminating" | "empty" | "incomplete" | undefined {
			const live = readNamespace();
			if (!live) return "empty";
			if (live.name !== namespace || live.uid !== current?.uid || live.labels?.["agent-infra.agora.io/environment"] !== slot) throw new Error();
			if (live.deletionTimestamp) return "terminating";
			if (live.labels["agent-infra.agora.io/preview-status"] !== "ready") return "incomplete";
		}
		function readMarker() {
			let object;
			try {
				object = get("secret", secretName, "-n", namespace, "--ignore-not-found", "-o", "json");
			} catch {
				// Deletion may have removed the reader's RoleBinding between the two named reads.
				const state = namespaceTransition();
				if (state) return { state } as const;
				throw new Error();
			}
			return object ? { object } as const : { state: namespaceTransition() ?? "incomplete" } as const;
		}
		const first = readMarker();
		if (!first.object) return { slot, state: first.state };
		const marker = first.object;
		if (marker.metadata.name !== secretName || marker.metadata.namespace !== namespace || !marker.metadata.resourceVersion) throw new Error();
		function markerField(marker: Resource, key: string) {
			return Buffer.from(marker.data?.[key] ?? "", "base64").toString("utf8");
		}
		function matchesMarker(object: Resource) {
			const markerUid = markerField(object, "namespaceUid");
			return matchesInstalledPreviewSlot(markerField(object, "slot") || undefined, slot) &&
				((slot === "p1" && !markerUid) || markerUid === current?.uid);
		}
		if (!matchesMarker(marker)) throw new Error();
		const field = (key: string) => markerField(marker, key);
		if (["changing", "initializing"].includes(field("state"))) {
			const withdrawal = field("claudePaseoWithdrawal");
			const candidate = withdrawal ? { state: "withdrawing" as const } :
				field("claudePaseoPlan") ? { state: "awaiting-verification" as const } : undefined;
			return { slot, state: "incomplete", ...(candidate && { candidate }) };
		}
		const revision = Number(field("revision"));
		const createdAt = current.creationTimestamp;
		if (field("state") !== "deployed" || !Number.isSafeInteger(revision) || revision < 1 ||
			!createdAt || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/u.test(createdAt)) throw new Error();
		const { branch, sourceSha } = previewSource(field("branch"), field("sourceSha"));
		const configurationVersion = field("configurationVersion");
		if (configurationVersion && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(configurationVersion)) throw new Error();
		const verified = previewRun(field("runId"), field("attempt"));
		const installedRunId = field("installedRunId");
		const installedAttempt = field("installedAttempt");
		const installed = installedRunId || installedAttempt ? previewRun(installedRunId, installedAttempt) : verified;
		const candidateReceipt = field(previewCandidateAdoptionReceiptKey);
		const receipt = candidateReceipt && parsePreviewCandidateAdoptionReceiptV1(JSON.parse(candidateReceipt));
		if (receipt && (receipt.markerUid !== marker.metadata.uid || receipt.namespaceUid !== current.uid ||
			receipt.slot !== slot || receipt.source !== sourceSha || receipt.revision !== revision ||
			receipt.installed.runId !== installed.runId || receipt.installed.attempt !== installed.attempt ||
			receipt.verified.runId !== verified.runId || receipt.verified.attempt !== verified.attempt)) throw new Error();
		const workloads: Record<string, { ready: number; desired: number }> = {};
		let complete = true;
		try {
			for (const name of [...previewDeployments, "agent-infra-postgres"]) {
				const resource = name === "agent-infra-postgres" ? "statefulsets" : "deployments";
				const live = get("--raw", "/apis/apps/v1/namespaces/" + namespace + "/" + resource + "/" + name + "/status");
				const desired = live?.spec?.replicas;
				const ready = live?.status?.readyReplicas ?? 0;
				if (!live || live.metadata.name !== name || live.metadata.namespace !== namespace ||
					typeof desired !== "number" || !Number.isSafeInteger(desired) || desired < 0 || !Number.isSafeInteger(ready) || ready < 0 ||
					!Number.isSafeInteger(live.metadata.generation) || live.status?.observedGeneration !== live.metadata.generation) throw new Error();
				workloads[name] = { ready, desired };
			}
		} catch {
			complete = false;
		}
		// Reject a sample crossing a deployment, namespace recreation or destroy.
		const last = readMarker();
		if (!last.object) return { slot, state: last.state };
		const transition = namespaceTransition();
		if (transition) return { slot, state: transition };
		const finalMarker = last.object;
		if (finalMarker.metadata.name !== secretName || finalMarker.metadata.namespace !== namespace || !matchesMarker(finalMarker)) throw new Error();
		if (marker.metadata.resourceVersion !== finalMarker.metadata.resourceVersion) {
			const state = Buffer.from(finalMarker.data?.state ?? "", "base64").toString("utf8");
			if (["initializing", "changing"].includes(state)) return { slot, state: "incomplete" };
			throw new Error();
		}
		if (!complete) throw new Error();
		const repository = "https://github.com/AgoraIO-Extensions/agent-infra";
		const runUrl = ({ runId, attempt }: ReturnType<typeof previewRun>) => repository + "/actions/runs/" + runId + "/attempts/" + attempt;
		return {
			slot, state: "deployed", branchSha256: createHash("sha256").update(branch).digest("hex"),
			sourceSha, commit: repository + "/commit/" + sourceSha, sourceRun: runUrl(installed),
			...(configurationVersion ? { configurationVersion } : {}),
			...(installed.runId !== verified.runId || installed.attempt !== verified.attempt
				? { verificationRun: runUrl(verified) } : {}),
			revision, createdAt, workloads,
			...(receipt && { candidate: {
				state: receipt.validUntil <= Date.now() ? "expired" : "recorded",
				scopeSha256: receipt.scopeSha256, bindingSha256: receipt.bindingSha256, validUntil: receipt.validUntil,
			} }),
		};
	} catch {
		throw new Error("PREVIEW_STATUS_UNAVAILABLE");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

if (import.meta.main || (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
	try {
		const receipt = main(process.argv[2] ?? "", process.env);
		console.log(JSON.stringify(receipt));
		if ("passed" in receipt && !receipt.passed) process.exitCode = 1;
		if (process.env.GITHUB_STEP_SUMMARY) {
			const result = JSON.stringify(receipt, null, 2).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
			const links = "sourceRun" in receipt && receipt.sourceRun && receipt.commit ? "[来源部署运行](" + receipt.sourceRun + ") · [源提交](" + receipt.commit + ")\n\n" : "";
			appendFileSync(process.env.GITHUB_STEP_SUMMARY, links + "<pre>" + result + "</pre>\n");
		}
	} catch {
		console.error("PREVIEW_STATUS_UNAVAILABLE");
		process.exitCode = 1;
	}
}
