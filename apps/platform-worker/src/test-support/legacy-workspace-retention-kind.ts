import assert from "node:assert/strict";
import { execFile as execFileCallback, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { WorkspaceCheckpointRestoreV1Schema } from "@agent-infra/contracts/files";
import { sessionSandboxArchiveTokenV1 } from "@agent-infra/platform-core";
import type { V1PersistentVolumeClaim, V1Pod } from "@kubernetes/client-node";
import { expect } from "vitest";
import { workloadTestPolicy } from "../kubernetes.fixture.js";
import type { createWorkerKubernetesClientV1 } from "../kubernetes-client.js";
import type { SessionSandboxAllocationV1 } from "../session-workload-adapter.js";
import { createSessionWorkspaceArchiver } from "../session-workspace-archive.js";
import { sessionWorkspacePvcPort } from "../session-workspace-retention.js";
import {
	sessionSandboxDeploymentTokenFixture,
	sessionSandboxRuntimeAuthFixture,
} from "./session-sandbox-v4.js";

const execFile = promisify(execFileCallback);
type ConversionStore = Parameters<
	typeof createSessionWorkspaceArchiver
>[0]["store"];
type CopyIntent = NonNullable<
	Awaited<ReturnType<ConversionStore["readPvcArchive"]>>
>;

export async function seedRetainedWorkspaceFromRuntime(input: {
	kubeArgs: string[];
	client: ReturnType<typeof createWorkerKubernetesClientV1>;
	allocation: SessionSandboxAllocationV1;
	fixtureImage: string;
}) {
	const { client, allocation, fixtureImage, kubeArgs } = input;
	const name = allocation.pvcName;
	const seedPod = "legacy-workspace-seed";
	await client.create<V1PersistentVolumeClaim>({
		apiVersion: "v1",
		kind: "PersistentVolumeClaim",
		metadata: { namespace: allocation.namespace, name },
		spec: {
			accessModes: ["ReadWriteOnce"],
			resources: { requests: { storage: "1Gi" } },
		},
	});
	await client.create<V1Pod>({
		apiVersion: "v1",
		kind: "Pod",
		metadata: { namespace: allocation.namespace, name: seedPod },
		spec: {
			automountServiceAccountToken: false,
			containers: [
				{
					name: "seed",
					image: fixtureImage,
					command: ["node", "-e", "setInterval(() => {}, 1000)"],
					securityContext: { runAsUser: 0 },
					volumeMounts: [{ name: "source", mountPath: "/legacy" }],
				},
			],
			volumes: [{ name: "source", persistentVolumeClaim: { claimName: name } }],
		},
	});
	await execFile("kubectl", [
		...kubeArgs,
		"wait",
		"--for=condition=Ready",
		`pod/${seedPod}`,
		"--timeout=65s",
	]);
	const { stdout } = await execFile(
		"kubectl",
		[
			...kubeArgs,
			"exec",
			`pod/${allocation.podName}`,
			"-c",
			"runtime",
			"--",
			"tar",
			"-C",
			"/workspace",
			"-cf",
			"-",
			".",
		],
		{ encoding: "buffer", maxBuffer: 64 * 1024 ** 2, timeout: 30_000 },
	);
	await new Promise<void>((resolve, reject) => {
		const child = spawn(
			"kubectl",
			[
				...kubeArgs,
				"exec",
				"-i",
				`pod/${seedPod}`,
				"--",
				"sh",
				"-ec",
				"tar -xf - -C /legacy && chown -R 1000:1000 /legacy",
			],
			{ stdio: ["pipe", "ignore", "inherit"] },
		);
		child.once("error", reject);
		child.once("close", (code) => {
			if (code === 0) resolve();
			else reject(new Error(`Legacy workspace seed failed: ${code}`));
		});
		child.stdin.on("error", reject);
		child.stdin.end(stdout);
	});
	const seeded = await client.read<V1Pod>("Pod", seedPod);
	assert(seeded);
	await client.delete(seeded);
	await execFile("kubectl", [
		...kubeArgs,
		"wait",
		"--for=delete",
		`pod/${seedPod}`,
		"--timeout=60s",
	]);
	const claim = await sessionWorkspacePvcPort(client).read(name);
	assert(claim);
	return claim;
}

export async function archiveRetainedPiWorkspace(input: {
	client: ReturnType<typeof createWorkerKubernetesClientV1>;
	allocation: SessionSandboxAllocationV1;
	claim: NonNullable<
		Awaited<ReturnType<ReturnType<typeof sessionWorkspacePvcPort>["read"]>>
	>;
	origin: string;
	fixture: string;
	readStatus: () => Promise<{
		restore: ReturnType<typeof WorkspaceCheckpointRestoreV1Schema.parse>;
		archiveSaved: boolean;
		interruptedArchiveConfirms: number;
	}>;
}) {
	const { client, allocation, origin, fixture, readStatus } = input;
	const baseCheckpoint = allocation.checkpoint;
	assert(baseCheckpoint);
	const { namespace, sandboxId, agentId, sessionId, generation, pvcName } =
		allocation;
	const target = {
		...input.claim,
		name: pvcName,
		namespace,
		sandboxId,
		agentId,
		sessionId,
		sessionGeneration: generation,
		resourceFence: allocation.resourceFence + 1,
	};
	const profile = {
		...baseCheckpoint,
		namespace,
		templateImage: allocation.imageDigest,
	};
	const operationId = randomUUID();
	let intent: CopyIntent | undefined = {
		target,
		profile,
		operationId,
		phase: "copy",
		sequence: 1,
		chargeApplicable: true,
	};
	const pvc = sessionWorkspacePvcPort(client);
	const configureFixture = async (podUid: string, hold: boolean) => {
		const token = sessionSandboxArchiveTokenV1(
			sessionSandboxDeploymentTokenFixture,
			{ namespace, sandboxId, generation, resourceFence: target.resourceFence },
			operationId,
			podUid,
		);
		const response = await fetch(`${fixture}/fixture/archive`, {
			method: "POST",
			body: JSON.stringify({ token, operationId, podUid, hold }),
		});
		expect(response.status).toBe(204);
	};
	const archiver = createSessionWorkspaceArchiver({
		store: {
			async pendingPvcArchives() {
				return { targets: intent ? [intent] : [], next: "" };
			},
			withPvcArchiveLock: async (_id, apply) => apply(),
			readPvcArchive: async () => intent,
			duePvcArchives: async () => ({ candidates: [], next: "" }),
			preparePvcArchive: async () => {
				throw new Error("Archive intent already captured");
			},
			async authorizePvcArchiveCopy(current, podUid) {
				if (current.podUid) {
					expect(current.podUid).toBe(podUid);
					return;
				}
				await configureFixture(podUid, true);
				intent = { ...current, podUid };
			},
			async releasePvcArchivePod(current, podUid) {
				expect(current.podUid).toBe(podUid);
				const { podUid: _previous, ...unbound } = current;
				intent = unbound;
			},
			async prepareArchivedPvcDeletion(current, podUid) {
				expect(current.podUid).toBe(podUid);
				expect(current.result?.outcome).toBe("saved");
				intent = { ...current, phase: "delete" };
			},
			async completePvcArchive() {
				expect(await pvc.read(pvcName)).toBeNull();
				intent = undefined;
			},
			async completePvcArchiveOverLimit() {
				throw new Error("Expected the legacy Pi archive to fit");
			},
		},
		client,
		pvc,
		admission: {
			profile,
			policy: {
				...workloadTestPolicy,
				namespace,
				runtimeAuth: {
					...sessionSandboxRuntimeAuthFixture,
					fileExchangeOrigin: origin,
				},
				dnsEgress: allocation.egress.dnsEgress,
				fileExchangeEgress: allocation.egress.fileExchangeEgress,
			},
			serviceToken: sessionSandboxDeploymentTokenFixture,
		},
	});
	const signal = AbortSignal.timeout(180_000);
	let interruptedPodUid: string | undefined;
	let saved: Awaited<ReturnType<typeof readStatus>> | undefined;
	while (intent && !signal.aborted) {
		await archiver.runOnce(signal);
		if (!intent) break;
		const status = await readStatus();
		if (status.interruptedArchiveConfirms > 0 && !interruptedPodUid) {
			expect(await pvc.read(pvcName)).toMatchObject({ uid: target.uid });
			expect(status.archiveSaved).toBe(false);
			assert(intent.podUid);
			interruptedPodUid = intent.podUid;
			await configureFixture(interruptedPodUid, false);
		}
		if (status.archiveSaved && !intent.result) {
			expect(intent.podUid).toBe(interruptedPodUid);
			intent = {
				...intent,
				result: { outcome: "saved" },
			};
			saved = status;
		}
		await delay(500);
	}
	assert(
		interruptedPodUid && saved && !intent,
		"Retained workspace conversion must converge after interrupted confirm",
	);
	expect(await pvc.read(pvcName)).toBeNull();
	return {
		restore: saved.restore,
		originalPvcUid: target.uid,
		archivePodUid: interruptedPodUid,
		interruptedArchiveConfirms: saved.interruptedArchiveConfirms,
	};
}
