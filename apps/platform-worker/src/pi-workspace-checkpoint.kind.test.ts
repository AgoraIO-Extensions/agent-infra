import assert from "node:assert/strict";
import { execFile as execFileCallback, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	createRuntimeExecutionGrantVerifierV2,
	registeredSessionPodToken,
} from "@agent-infra/agent-runtime";
import {
	canonicalWorkspaceCheckpointChainV1,
	WorkspaceCheckpointRestoreV1Schema,
	workspaceCheckpointHostControlPathV1,
} from "@agent-infra/contracts/files";
import {
	RuntimeEventReplayResponseV4Schema,
	RuntimeExecutionGrantV2Schema,
	RuntimeModelConfigurationV4Schema,
	RuntimeStatusResponseV3Schema,
	RuntimeSubmitTurnTransportV4Schema,
	runtimeOperationDigestInputV4,
} from "@agent-infra/contracts/runtime";
import {
	type ConversationDispatchStorePortV1,
	type ConversationNormalizedEventV1,
	ConversationRuntimeHostError,
	sessionSandboxFileExchangeTokenV1,
} from "@agent-infra/platform-core";
import {
	KubeConfig,
	type V1ConfigMap,
	type V1Pod,
	type V1Service,
} from "@kubernetes/client-node";
import { expect, it } from "vitest";
import { requestDigest } from "../../../packages/agent-runtime/src/file-runtime-store.js";
import { createConversationDispatchUseCaseV1 } from "../../../packages/platform-core/src/conversation-dispatch.js";
import { runtimeServiceVerifier } from "../../agent-runtime-host/src/app.js";
import { sessionScopeAttestationV1 } from "./container-boundary-attestation.js";
import { createWorkerKubernetesClientV1 } from "./kubernetes-client.js";
import {
	createSessionSandboxWorkloadAdapterV1,
	type SessionSandboxAllocationV1,
	sdkOrExecutorPodSpecMatches,
	sessionSandboxResourcesV1,
} from "./session-workload-adapter.js";
import {
	archiveRetainedPiWorkspace,
	seedRetainedWorkspaceFromRuntime,
} from "./test-support/legacy-workspace-retention-kind.js";
import {
	keySentinel,
	runtimeV4Harness,
	signing,
	signingKeys,
} from "./test-support/runtime-v4.js";
import {
	sessionSandboxDeploymentTokenFixture,
	sessionSandboxRuntimeInputFixture,
} from "./test-support/session-sandbox-v4.js";
import { confirmWorkspaceCheckpointRestoreV1 } from "./workspace-checkpoint-control.js";

const execFile = promisify(execFileCallback);
const fixtureName = "platform-api";
const scope = {
	agentId: "agent",
	sessionId: "conversation",
	sandboxId: "00000000-0000-4000-8000-000000000092",
};
const name = `sandbox-${scope.sandboxId}`;
const entrypoint = "/fixture/checkpoint-service.mjs";
const fixtureVolume = {
	name: "checkpoint-fixture",
	configMap: { name: "checkpoint-fixture" },
};
const fixtureMount = {
	name: fixtureVolume.name,
	mountPath: "/fixture",
	readOnly: true,
};

const fixtureLabels = { component: fixtureName };

function checkpointFixtureAllocation(
	namespace: string,
	imageDigest: string,
	initImage: string,
) {
	const origin = `http://${fixtureName}.${namespace}.svc:3000`;
	const identity = {
		namespace,
		sandboxId: scope.sandboxId,
		generation: 1,
		resourceFence: 1,
	};
	const fileToken = sessionSandboxFileExchangeTokenV1(
		sessionSandboxDeploymentTokenFixture,
		identity,
	);
	const runtime = sessionSandboxRuntimeInputFixture({ ...scope, namespace });
	const { serviceToken } = runtime;
	const checkpoint = {
		volumeBytes: 16 * 1024 ** 3,
		ephemeralStorageBytes: 20 * 1024 ** 3,
		initImage,
	};
	const allocation = {
		...identity,
		...scope,
		checkpoint,
		schemaVersion: 1,
		channelId: "web",
		principal: { kind: "user", id: "user" },
		resourceName: name,
		workspaceScope: scope.sandboxId,
		podName: name,
		serviceName: name,
		serviceAccountName: name,
		pvcName: name,
		networkPolicyName: name,
		secretName: name,
		imageDigest,
		containerPort: 8080,
		workspaceMountPath: "/workspace",
		authorizedIngressSelector: { component: "worker" },
		resources: {
			requests: { cpu: "400m", memory: "512Mi" },
			limits: { cpu: "2", memory: "2Gi" },
		},
		storageSize: "1Gi",
		desiredState: "running",
		egress: {
			dnsEgress: [
				{ namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
			],
			fileExchangeEgress: [
				{
					destination: { namespace, podLabels: fixtureLabels },
					port: 3000,
				},
			],
		},
		runtime: {
			...runtime,
			driver: "pi",
			transport: "paseo-sdk-pod",
			workerId: signing.workerId,
			grantIssuer: signing.issuer,
			grantKeyId: signing.keyId,
			grantPublicKey: signingKeys.publicKey
				.export({ type: "spki", format: "pem" })
				.toString(),
			sessionScopeAttestation: sessionScopeAttestationV1(
				serviceToken,
				`${scope.agentId}:${scope.sessionId}`,
			),
			fileExchange: { origin, serviceToken: fileToken },
			modelConfiguration: JSON.stringify({
				schemaVersion: 4,
				configVersion: "pi-kind-checkpoint",
				defaultModelOptionId: "option",
				defaultReasoningLevel: "high",
				modelOptions: [
					{
						modelOptionId: "option",
						protocol: "anthropic-messages-v1",
						authentication: "bearer",
						endpoint: "http://127.0.0.1:3006",
						model: "claude-opus-5",
						reasoningLevels: ["high"],
					},
				],
			}),
		},
	} satisfies SessionSandboxAllocationV1;
	return { allocation, origin, fileToken, serviceToken, checkpoint };
}

it("renders the Pi checkpoint Pod used for both kind loss scenarios", () => {
	const image = `localhost:5000/workload@sha256:${"1".repeat(64)}`;
	const { allocation } = checkpointFixtureAllocation(
		"pi-checkpoint-local",
		image,
		image,
	);
	assert(allocation.runtime);
	RuntimeModelConfigurationV4Schema.parse(
		JSON.parse(allocation.runtime.modelConfiguration),
	);
	const [, , , , pod] = sessionSandboxResourcesV1(allocation);
	expect(pod.kind).toBe("Pod");
	expect(pod.spec?.containers.map(({ name }) => name)).toEqual([
		"runtime",
		"pi-paseo",
	]);
	expect(pod.spec?.initContainers?.map(({ name }) => name)).toContain(
		"workspace-checkpoint-restore",
	);
	expect(
		pod.spec?.volumes?.find(({ name }) => name === "workspace")?.emptyDir,
	).toBeDefined();
});

it("limits the acceptance projection to p1 and tolerates only its absence on older Pods", () => {
	const image = `localhost:5000/workload@sha256:${"1".repeat(64)}`;
	const envName = "AGENT_INFRA_RUNTIME_CHECKPOINT_NAMESPACE";
	const { allocation } = checkpointFixtureAllocation(
		"agent-infra-preview-p1",
		image,
		image,
	);
	const [, , , , pod] = sessionSandboxResourcesV1(allocation);
	assert(pod.spec);
	const host = pod.spec.containers[0];
	assert(host);
	expect(host.env?.find(({ name }) => name === envName)).toEqual({
		name: envName,
		valueFrom: {
			fieldRef: { apiVersion: "v1", fieldPath: "metadata.namespace" },
		},
	});
	expect(
		host.volumeMounts?.find(({ mountPath }) => mountPath === "/tmp")?.name,
	).toBe("runtime-tmp");
	expect(
		pod.spec.containers[1]?.volumeMounts?.some(
			({ name }) => name === "runtime-tmp",
		),
	).toBe(false);

	const legacy = structuredClone(pod.spec);
	assert(legacy.containers[0]);
	legacy.containers[0].env = legacy.containers[0].env?.filter(
		({ name }) => name !== envName,
	);
	expect(sdkOrExecutorPodSpecMatches(legacy, pod.spec)).toBe(true);

	for (const incorrect of [
		{ name: envName, value: "agent-infra-preview-p1" },
		{ name: envName, value: "agent-infra" },
		{ name: envName, valueFrom: { fieldRef: { fieldPath: "metadata.name" } } },
	]) {
		const drift = structuredClone(legacy);
		drift.containers[0]?.env?.push(incorrect);
		expect(sdkOrExecutorPodSpecMatches(drift, pod.spec)).toBe(false);
	}

	const { allocation: production } = checkpointFixtureAllocation(
		"agent-infra",
		image,
		image,
	);
	const [, , , , productionPod] = sessionSandboxResourcesV1(production);
	expect(
		productionPod.spec?.containers[0]?.env?.some(
			({ name }) => name === envName,
		),
	).toBe(false);
});

function workerTargetForPod(
	serviceToken: string,
	target: { address: string; podUid: string },
) {
	return {
		baseUrl: target.address,
		serviceToken: registeredSessionPodToken(serviceToken, target.podUid),
		workerId: signing.workerId,
	};
}

it("authenticates the Pi checkpoint Worker against the current Pod UID", () => {
	const image = `localhost:5000/workload@sha256:${"1".repeat(64)}`;
	const { serviceToken } = checkpointFixtureAllocation(
		"pi-checkpoint-local",
		image,
		image,
	);
	const address = "http://127.0.0.1:8080";
	const original = { address, podUid: "original-pod" };
	const replacement = { address, podUid: "replacement-pod" };
	const originalAccepts = runtimeServiceVerifier({
		serviceToken,
		registeredPodUid: original.podUid,
	});
	const replacementAccepts = runtimeServiceVerifier({
		serviceToken,
		registeredPodUid: replacement.podUid,
	});
	const originalBearer = `Bearer ${workerTargetForPod(serviceToken, original).serviceToken}`;
	const replacementBearer = `Bearer ${workerTargetForPod(serviceToken, replacement).serviceToken}`;

	expect(originalAccepts(originalBearer)).toBe(true);
	expect(replacementAccepts(originalBearer)).toBe(false);
	expect(replacementAccepts(replacementBearer)).toBe(true);
});

async function until<T>(
	read: () => Promise<T>,
	accepted: (value: T) => boolean,
	options?: { retryPendingCheckpoint: true },
) {
	for (let attempt = 0; attempt < 90; attempt++) {
		try {
			const value = await read();
			if (accepted(value)) return value;
		} catch (error) {
			if (
				!options?.retryPendingCheckpoint ||
				!(error instanceof ConversationRuntimeHostError) ||
				error.code !== "WORKSPACE_CHECKPOINT_PENDING" ||
				!error.retryable
			)
				throw error;
		}
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
	throw new Error("Pi checkpoint fixture did not converge");
}

it.each([
	["WORKSPACE_CHECKPOINT_PENDING", true, 503, 2],
	["WORKSPACE_CHECKPOINT_PENDING", false, 503, 1],
	["RUNTIME_UNAVAILABLE", true, 503, 1],
	["RUNTIME_SERVICE_UNAUTHORIZED", false, 401, 1],
] as const)(
	"retries only retryable pending checkpoint status (%s, retryable %s)",
	async (code, retryable, status, expectedReads) => {
		const h = runtimeV4Harness();
		try {
			Object.assign(h.claim, { executionStatus: "unknown" });
			Object.assign(h.state, {
				executionStatus: "unknown",
				requiredCheckpointSequence: 1,
			});
			h.fetcher
				.mockResolvedValueOnce(
					Response.json(
						{
							schemaVersion: 1,
							code,
							retryable,
							message: "Fixture error",
							traceId: "trace",
						},
						{ status },
					),
				)
				.mockResolvedValueOnce(
					Response.json({
						schemaVersion: 3,
						hostSessionRef: h.state.hostSessionRef,
						executionId: h.claim.executionId,
						outcome: "found",
						status: "completed",
					}),
				);
			const query = h.runtime.runtimeHost.recoverOriginalStatus;
			assert(query);
			const read = async () =>
				query({ ...h.events(await h.authorize()), schemaVersion: 2 });
			const result = until(
				read,
				(value) => value.outcome === "found" && value.status === "completed",
				{ retryPendingCheckpoint: true },
			);
			if (expectedReads === 2)
				await expect(result).resolves.toMatchObject({
					outcome: "found",
					status: "completed",
				});
			else await expect(result).rejects.toMatchObject({ code, retryable });
			expect(h.fetcher).toHaveBeenCalledTimes(expectedReads);
			for (const [url, init] of h.fetcher.mock.calls) {
				expect(String(url)).toMatch(/\/status$/);
				expect(JSON.parse(String(init?.body))).toMatchObject({
					executionId: h.claim.executionId,
					requiredCheckpointSequence: 1,
				});
			}
		} finally {
			h.runtime.close();
		}
	},
);

async function forward(kubeArgs: string[], pod: string, port: number) {
	const child = spawn(
		"kubectl",
		[...kubeArgs, "port-forward", `pod/${pod}`, `:${port}`],
		{
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	let output = "";
	try {
		const address = await new Promise<string>((resolve, reject) => {
			const timeout = setTimeout(
				() => reject(new Error("Port-forward did not start")),
				15_000,
			);
			timeout.unref();
			child.on("error", reject);
			child.once("exit", () => reject(new Error("Port-forward exited")));
			child.stdout.on("data", (data) => {
				output += String(data);
				const match = /Forwarding from 127\.0\.0\.1:(\d+)/.exec(output);
				if (!match) return;
				clearTimeout(timeout);
				resolve(`http://127.0.0.1:${match[1]}`);
			});
			child.stderr.resume();
		});
		return { address, close: () => child.kill() };
	} catch (error) {
		child.kill();
		throw error;
	}
}

async function startModelProxy(
	kubeArgs: string[],
	script: string,
	origin: string,
) {
	// The containers share loopback. Run the proxy in the Runtime container
	// so the Pi companion can prove its own process namespace is quiescent.
	const proxy = spawn(
		"kubectl",
		[
			...kubeArgs,
			"exec",
			"-i",
			`pod/${name}`,
			"-c",
			"runtime",
			"--",
			"/usr/local/bin/node",
			"--input-type=module",
			"-",
			"model-proxy",
			origin,
			keySentinel,
		],
		{ stdio: ["pipe", "pipe", "ignore"] },
	);
	try {
		await new Promise<void>((resolve, reject) => {
			const timeout = setTimeout(
				() => reject(new Error("Model proxy did not start")),
				15_000,
			);
			timeout.unref();
			proxy.once("error", reject);
			proxy.once("exit", () => reject(new Error("Model proxy exited")));
			proxy.stdin.once("error", reject);
			let output = "";
			proxy.stdout.on("data", (data) => {
				output += String(data);
				if (output.includes("MODEL_PROXY_READY\n")) {
					clearTimeout(timeout);
					resolve();
				}
			});
			proxy.stdin.end(script);
		});
		return proxy;
	} catch (error) {
		proxy.kill();
		throw error;
	}
}

function recoveryStore(h: ReturnType<typeof runtimeV4Harness>) {
	const errorCodes: string[] = [];
	const persistedEvents: ConversationNormalizedEventV1[] = [];
	function persistExecutionStatus(
		executionStatus: typeof h.claim.executionStatus | undefined,
	) {
		if (executionStatus === undefined) return;
		Object.assign(h.claim, { executionStatus });
		Object.assign(h.state, { executionStatus });
	}
	const store: ConversationDispatchStorePortV1 = {
		async claim() {
			return { outcome: "claimed", claim: { ...h.claim } };
		},
		async renew() {
			return true;
		},
		async prepareRuntimeDispatch() {
			return true;
		},
		async cancelUnaccepted() {
			throw new Error("Delivered Pi Turn cannot be cancelled as unsent");
		},
		async releaseUnsentDispatch() {
			throw new Error("Delivered Pi Turn cannot be rearmed");
		},
		async recordRuntimeResponse({ hostSessionRef, transition }) {
			Object.assign(h.claim, { hostSessionRef });
			Object.assign(h.state, { hostSessionRef });
			persistExecutionStatus(transition.executionStatus);
			return true;
		},
		async finish({ transition, errorCode }) {
			persistExecutionStatus(transition.executionStatus);
			if (errorCode) errorCodes.push(errorCode);
			return true;
		},
		async retry({ transition, errorCode }) {
			persistExecutionStatus(transition.executionStatus);
			errorCodes.push(errorCode);
			return true;
		},
	};
	const dispatch = createConversationDispatchUseCaseV1(
		{
			store,
			authorization: h.runtime.authorization,
			runtimeHost: h.runtime.runtimeHost,
			events: {
				async persist(command) {
					persistedEvents.push(command.event);
					Object.assign(h.claim, { runtimeCursor: command.runtimeCursor });
					Object.assign(h.state, { runtimeCursor: command.runtimeCursor });
					persistExecutionStatus(command.transition?.executionStatus);
					return {
						outcome: "accepted",
						event: {
							schemaVersion: 1,
							eventId: command.adapterEventKey,
							conversationId: command.conversationId,
							executionId: command.executionId,
							sequence: persistedEvents.length,
							conversationCursor: persistedEvents.length,
							occurredAt: command.occurredAt,
							event: command.event,
						},
					};
				},
			},
		},
		{ retryDelayMs: 0 },
	);
	return {
		errorCodes,
		persistedEvents,
		dispatch: () => {
			h.setNow(Date.now());
			return dispatch.dispatch({
				schemaVersion: 1,
				itemId: h.claim.itemId,
				workerId: h.claim.leaseOwner,
			});
		},
	};
}

it("reclaims a delivered Pi Turn after its checkpoint evidence is missing", async () => {
	const h = runtimeV4Harness();
	try {
		Object.assign(h.claim, { executionStatus: "unknown" });
		Object.assign(h.state, {
			executionStatus: "unknown",
			requiredCheckpointSequence: 2,
		});
		h.fetcher.mockResolvedValueOnce(
			Response.json({
				schemaVersion: 3,
				hostSessionRef: h.state.hostSessionRef,
				executionId: h.claim.executionId,
				outcome: "evidence_missing",
				restoredCheckpointSequence: 1,
			}),
		);
		const recovery = recoveryStore(h);
		expect(await recovery.dispatch()).toMatchObject({ outcome: "unknown" });
		Object.assign(h.claim, { recoveryElapsedMs: 300_000 });
		expect(await recovery.dispatch()).toMatchObject({ outcome: "rejected" });
		expect(recovery.errorCodes).toEqual([
			"RUNTIME_CHECKPOINT_EVIDENCE_MISSING",
			"RUNTIME_RECOVERY_TIMEOUT",
		]);
		expect(h.fetcher).toHaveBeenCalledTimes(1);
	} finally {
		h.runtime.close();
	}
});

it("drains a confirmed Pi Turn using the terminal recovery authority", async () => {
	const h = runtimeV4Harness();
	const verify = createRuntimeExecutionGrantVerifierV2(
		new Map([[signing.keyId, signingKeys.publicKey]]),
	);
	const commands: string[] = [];
	try {
		Object.assign(h.claim, { executionStatus: "unknown" });
		Object.assign(h.state, {
			executionStatus: "unknown",
			requiredCheckpointSequence: 1,
		});
		h.fetcher.mockImplementation(async (url, init) => {
			const path = new URL(String(url)).pathname;
			const body = JSON.parse(String(init?.body));
			const { claims } = verify(
				RuntimeExecutionGrantV2Schema.parse(body.grant),
			);
			if (path.endsWith("/status"))
				return Response.json({
					schemaVersion: 3,
					hostSessionRef: h.state.hostSessionRef,
					executionId: h.claim.executionId,
					outcome: "found",
					status: "completed",
				});
			expect(claims).toMatchObject({
				purpose: "control",
				reason: "recovery",
				controlRecordId: "control-recovery",
			});
			expect(h.state.executionStatus).toBe("completed");
			commands.push(...claims.allowedCommands);
			if (path.endsWith("/events/read"))
				return Response.json({
					schemaVersion: 4,
					hostSessionRef: h.state.hostSessionRef,
					executionId: h.claim.executionId,
					events: [
						{
							schemaVersion: 1,
							adapterEventKey: "terminal-event",
							cursor: "terminal-cursor",
							executionId: h.claim.executionId,
							occurredAt: new Date().toISOString(),
							type: "completed",
							payload: { status: "completed" },
						},
					],
				});
			expect(path).toMatch(/\/events\/ack$/);
			return Response.json({
				schemaVersion: 4,
				executionId: h.claim.executionId,
				confirmedCursor: body.confirmedCursor,
			});
		});
		const archive = recoveryStore(h);
		expect(await archive.dispatch()).toMatchObject({ outcome: "accepted" });
		expect(archive.persistedEvents).toEqual([
			{ type: "execution.status", status: "completed" },
		]);
		expect(commands).toEqual(["events.persist", "events.ack"]);
	} finally {
		h.runtime.close();
	}
});

it
	.skipIf(process.env.WORKLOAD_KIND_SESSION_TEST !== "1")
	.each(["midturn", "after-confirm", "legacy-retention"] as const)(
	"recovers a real Pi Turn after replacing its workspace (%s)",
	async (boundary) => {
		const env = process.env;
		const {
			KUBECONFIG: kubeconfig,
			WORKLOAD_KIND_CONTEXT: context,
			WORKLOAD_KIND_REPOSITORY: repository,
			WORKLOAD_KIND_IMAGE_A: fixtureDigest,
			WORKLOAD_KIND_HOST_IMAGE: hostDigest,
			WORKLOAD_KIND_CHECKPOINT_INIT_IMAGE: initImage,
			WORKLOAD_KIND_EVIDENCE_DIR: evidence,
		} = env;
		assert(
			kubeconfig &&
				context &&
				context.startsWith("kind-workload-") &&
				repository &&
				fixtureDigest &&
				hostDigest &&
				initImage &&
				evidence,
		);
		const namespace = `pi-checkpoint-${randomUUID().slice(0, 8)}`;
		const baseArgs = ["--kubeconfig", kubeconfig, "--context", context];
		const kubeArgs = [...baseArgs, "--namespace", namespace];
		const kubectl = (...args: string[]) =>
			execFile("kubectl", [...kubeArgs, ...args], { timeout: 120_000 });
		const config = new KubeConfig();
		config.loadFromFile(kubeconfig);
		config.setCurrentContext(context);
		const client = createWorkerKubernetesClientV1(namespace, config);
		const fixtureImage = `${repository}@${fixtureDigest}`;
		const restoreOperation = randomUUID();
		const { allocation, origin, fileToken, serviceToken, checkpoint } =
			checkpointFixtureAllocation(
				namespace,
				`${repository}@${hostDigest}`,
				initImage,
			);
		const harnesses: ReturnType<typeof runtimeV4Harness>[] = [];
		let runtimeForward:
			| (Awaited<ReturnType<typeof forward>> & { podUid: string })
			| undefined;
		let fixtureForward: Awaited<ReturnType<typeof forward>> | undefined;
		let modelProxy: Awaited<ReturnType<typeof startModelProxy>> | undefined;
		await execFile("kubectl", [...baseArgs, "create", "namespace", namespace]);
		try {
			const script = await readFile(
				new URL(
					"../../../tests/fixtures/workload/checkpoint-service.mjs",
					import.meta.url,
				),
				"utf8",
			);
			await client.create({
				apiVersion: "v1",
				kind: "ConfigMap",
				metadata: { namespace, name: fixtureVolume.configMap.name },
				data: { "checkpoint-service.mjs": script },
			} as V1ConfigMap);

			await client.create({
				apiVersion: "v1",
				kind: "Pod",
				metadata: { namespace, name: fixtureName, labels: fixtureLabels },
				spec: {
					volumes: [fixtureVolume],
					containers: [
						{
							name: fixtureName,
							image: fixtureImage,
							command: ["node", entrypoint],
							args: [
								"data",
								origin,
								fileToken,
								restoreOperation,
								boundary === "midturn" ? "2" : "0",
							],
							volumeMounts: [fixtureMount],
							readinessProbe: { httpGet: { path: "/healthz", port: 3000 } },
						},
					],
				},
			} as V1Pod);
			await client.create({
				apiVersion: "v1",
				kind: "Service",
				metadata: { namespace, name: fixtureName },
				spec: {
					selector: fixtureLabels,
					ports: [{ port: 3000, targetPort: 3000 }],
				},
			} as V1Service);
			await kubectl("wait", "--for=condition=Ready", `pod/${fixtureName}`);
			fixtureForward = await forward(kubeArgs, fixtureName, 3000);
			const dataAddress = fixtureForward.address;
			const stats = async () => {
				const response = await fetch(`${dataAddress}/fixture`);
				expect(response.ok).toBe(true);
				const value = (await response.json()) as {
					modelRequests: number;
					restore: unknown;
					archiveSaved: boolean;
					interruptedArchiveConfirms: number;
				};
				return {
					...value,
					restore: WorkspaceCheckpointRestoreV1Schema.parse(value.restore),
				};
			};
			const adapter = createSessionSandboxWorkloadAdapterV1({ client });
			async function startPod(next: SessionSandboxAllocationV1) {
				await adapter.apply(next);
				await kubectl(
					"wait",
					"--for=condition=Ready",
					`pod/${name}`,
					"--timeout=100s",
				);
				const pod = await client.read<V1Pod>("Pod", name);
				const podUid = pod?.metadata?.uid;
				assert(podUid);
				runtimeForward = {
					...(await forward(kubeArgs, name, 8080)),
					podUid,
				};
				const health = await fetch(`${runtimeForward.address}/healthz`);
				expect(health.ok).toBe(true);
				const hostAddress = runtimeForward.address;
				const controlOrigin = `http://${next.serviceName}.${next.namespace}.svc:${next.containerPort}`;
				const observation = await until(
					() =>
						adapter.observe(next, [], "business", (proof) =>
							confirmWorkspaceCheckpointRestoreV1({
								allocation: next,
								claim: {
									itemId: "prepare",
									leaseOwner: "instance",
									deliveryFence: 1,
								},
								intentId:
									next.checkpoint?.restore?.operationId ?? restoreOperation,
								proof,
								signing,
								client,
								getLeaseExpiry: async () => Date.now() + 20_000,
								signal: AbortSignal.timeout(20_000),
								fetch: (url, init) => {
									expect(String(url)).toBe(
										`${controlOrigin}${workspaceCheckpointHostControlPathV1}`,
									);
									return fetch(
										`${hostAddress}${workspaceCheckpointHostControlPathV1}`,
										init,
									);
								},
							}),
						),
					(value) => value.status === "ready",
				);
				modelProxy = await startModelProxy(kubeArgs, script, origin);
				return { podUid, observation };
			}
			const original = await startPod(allocation);
			const workspaceFile = `/workspace/pi-paseo-workspaces/${scope.sandboxId}/workspace/round-one.txt`;
			const workspaceContent = "Pi checkpoint workspace before Pod loss";
			const workspaceCommand = (script: string, ...args: string[]) =>
				kubectl(
					"exec",
					`pod/${name}`,
					"-c",
					"runtime",
					"--",
					"/usr/local/bin/node",
					"-e",
					script,
					...args,
				);
			await workspaceCommand(
				'const fs = require("node:fs"); const file = process.argv[1]; fs.mkdirSync(require("node:path").dirname(file), {recursive:true}); fs.writeFileSync(file, process.argv[2], {flag:"wx"});',
				workspaceFile,
				workspaceContent,
			);
			let submitted = 0;
			let loseTerminalReply = false;
			let terminalReplyDropped = false;
			function execution(sequence: number, hostSessionRef: string | null) {
				const h = runtimeV4Harness();
				let terminalEventRead = false;
				let acknowledged = false;
				harnesses.push(h);
				const executionId = sequence === 1 ? "execution" : "execution-next";
				const turnId = sequence === 1 ? "turn" : "turn-next";
				const input = {
					text: `Pi checkpoint turn ${sequence}`,
					attachments: [],
				};
				Object.assign(h.claim, {
					executionId,
					turnId,
					hostSessionRef,
					input,
					executionStatus: "submitted",
				});
				Object.assign(h.state, {
					hostSessionRef,
					originalSubmitHostSessionRef: hostSessionRef,
					executionStatus: "submitted",
					requiredCheckpointSequence: sequence,
					workspaceCheckpoint: {
						baseSequence: sequence - 1,
						operationId: randomUUID(),
						sequence,
					},
				});
				h.setRecord({ ...h.record(), executionId });
				const pinned = h.accepted();
				assert(pinned);
				h.setAccepted({
					...pinned,
					scope: { ...pinned.scope, executionId, turnId, hostSessionRef },
					trustedHostSessionRef: hostSessionRef,
				});
				h.resolveRuntimeHost.mockImplementation(async () => {
					assert(runtimeForward);
					return workerTargetForPod(serviceToken, runtimeForward);
				});
				h.fetcher.mockImplementation(async (url, init) => {
					const path = String(url);
					if (path.endsWith("/v4/turns")) {
						submitted++;
						const { businessRequest } =
							RuntimeSubmitTurnTransportV4Schema.parse(
								JSON.parse(String(init?.body)),
							);
						Object.assign(h.state, {
							originalOperationDigest: requestDigest(
								runtimeOperationDigestInputV4(businessRequest),
							),
						});
					}
					const response = await fetch(url, init);
					if (response.ok && path.endsWith("/events/read")) {
						const body = RuntimeEventReplayResponseV4Schema.parse(
							await response.clone().json(),
						);
						terminalEventRead ||= body.events.some(
							(event) => event.type === "completed",
						);
					}
					if (response.ok && path.endsWith("/events/ack")) acknowledged = true;
					if (loseTerminalReply && path.endsWith("/status") && response.ok) {
						const status = RuntimeStatusResponseV3Schema.parse(
							await response.clone().json(),
						);
						if (status.outcome === "found" && status.status === "completed") {
							terminalReplyDropped = true;
							await response.body?.cancel();
							throw new Error(
								"Synthetic transport lost the original terminal response",
							);
						}
					}
					return response;
				});
				const authorize = async () => {
					h.setNow(Date.now());
					return h.authorize();
				};
				const read = async () => {
					const query = h.runtime.runtimeHost.recoverOriginalStatus;
					assert(query);
					return query({
						...h.events(await authorize()),
						schemaVersion: 2,
						executionId,
						turnId,
						hostSessionRef: h.state.hostSessionRef,
					});
				};
				async function submit() {
					const { hostSessionRef: _fixtureRef, ...request } = h.request(
						await authorize(),
					);
					return h.runtime.runtimeHost.dispatch({
						...request,
						executionId,
						turnId,
						...(hostSessionRef && { hostSessionRef }),
						input,
					});
				}
				function accept(ref: string) {
					Object.assign(h.claim, { hostSessionRef: ref });
					Object.assign(h.state, { hostSessionRef: ref });
					const current = h.accepted();
					assert(current);
					h.setAccepted({ ...current, trustedHostSessionRef: ref });
				}
				return {
					h,
					submit,
					read,
					accept,
					terminalEventRead: () => terminalEventRead,
					acknowledged: () => acknowledged,
				};
			}
			const first = execution(1, null);
			const accepted = await first.submit();
			// Retain the receipt only as the test oracle. Platform recovery starts
			// without a persisted Host Session Ref.
			expect(accepted.result.outcome).toBe("accepted");
			Object.assign(first.h.claim, { executionStatus: "unknown" });
			Object.assign(first.h.state, { executionStatus: "unknown" });
			let lost = first;
			if (boundary === "midturn") {
				const firstStatus = await until(
					first.read,
					(value) => value.outcome === "binding_found",
					{ retryPendingCheckpoint: true },
				);
				assert(firstStatus.hostSessionRef);
				first.accept(firstStatus.hostSessionRef);
				await until(
					first.read,
					(value) => value.outcome === "found" && value.status === "completed",
					{ retryPendingCheckpoint: true },
				);
				lost = execution(2, firstStatus.hostSessionRef);
				expect((await lost.submit()).result.outcome).toBe("accepted");
				Object.assign(lost.h.claim, { executionStatus: "unknown" });
				Object.assign(lost.h.state, { executionStatus: "unknown" });
				await until(stats, (value) => value.modelRequests === 2);
			} else {
				loseTerminalReply = true;
				await until(
					async () => {
						try {
							await first.read();
						} catch (error) {
							if (!terminalReplyDropped) throw error;
						}
						return terminalReplyDropped;
					},
					Boolean,
					{ retryPendingCheckpoint: true },
				);
				loseTerminalReply = false;
				expect(first.h.state.hostSessionRef).toBeNull();
			}
			const checkpointData = await stats();
			expect(checkpointData.restore.sequence).toBe(1);
			const retainedClaim =
				boundary === "legacy-retention"
					? await seedRetainedWorkspaceFromRuntime({
							kubeArgs,
							client,
							allocation,
							fixtureImage,
						})
					: undefined;
			const requiredSequence = boundary === "midturn" ? 2 : 1;
			expect(lost.h.state.requiredCheckpointSequence).toBe(requiredSequence);
			const originalUid = original.podUid;
			const current = await client.read<V1Pod>("Pod", name);
			assert(current && current.metadata?.uid === originalUid);
			await client.delete(current);
			await until(
				() => client.read<V1Pod>("Pod", name),
				(pod) => pod === null,
			);
			runtimeForward?.close();
			runtimeForward = undefined;
			modelProxy?.kill();
			modelProxy = undefined;
			const converted = retainedClaim
				? await archiveRetainedPiWorkspace({
						client,
						allocation,
						claim: retainedClaim,
						origin,
						fixture: dataAddress,
						readStatus: stats,
					})
				: undefined;
			const checkpointMetadata = converted?.restore ?? checkpointData.restore;
			const restore = {
				operationId: restoreOperation,
				sequence: checkpointMetadata.sequence,
				chainSha256: createHash("sha256")
					.update(canonicalWorkspaceCheckpointChainV1(checkpointMetadata))
					.digest("hex"),
			};
			const replacement = await startPod({
				...allocation,
				checkpoint: { ...checkpoint, restore },
			});
			expect(replacement.podUid).not.toBe(originalUid);
			expect(replacement.observation).toMatchObject({
				status: "ready",
				workspaceCheckpointRestore: {
					sequence: 1,
					podUid: replacement.podUid,
					chainSha256: restore.chainSha256,
				},
			});
			const restoredFile = await workspaceCommand(
				'process.stdout.write(require("node:fs").readFileSync(process.argv[1]));',
				workspaceFile,
			);
			expect(restoredFile.stdout).toBe(workspaceContent);
			const recovery = recoveryStore(lost.h);
			let recoveredOutcome: string;
			if (boundary === "midturn") {
				expect(await lost.read()).toMatchObject({
					outcome: "evidence_missing",
					restoredCheckpointSequence: 1,
				});
				expect(await recovery.dispatch()).toMatchObject({ outcome: "unknown" });
				expect(lost.h.claim.executionStatus).toBe("unknown");
				Object.assign(lost.h.claim, { recoveryElapsedMs: 300_000 });
				expect(await recovery.dispatch()).toMatchObject({
					outcome: "rejected",
				});
				expect(recovery.errorCodes).toEqual([
					"RUNTIME_CHECKPOINT_EVIDENCE_MISSING",
					"RUNTIME_RECOVERY_TIMEOUT",
				]);
				recoveredOutcome = "evidence_missing";
			} else {
				expect(await recovery.dispatch()).toMatchObject({ outcome: "unknown" });
				assert(first.h.state.hostSessionRef);
				expect(first.h.state.hostSessionRef).toBe(accepted.hostSessionRef);
				first.accept(first.h.state.hostSessionRef);
				recoveredOutcome = "completed";
			}
			expect(await first.read()).toMatchObject({
				outcome: "found",
				status: "completed",
				hostSessionRef: accepted.hostSessionRef,
			});
			assert(first.h.state.hostSessionRef);
			// Core commits the proven terminal status, then the Worker signs the
			// archive read and ACK under the persisted recovery control.
			const archive = recoveryStore(first.h);
			expect(await archive.dispatch()).toMatchObject({ outcome: "accepted" });
			expect(archive.errorCodes).toEqual([]);
			expect(first.terminalEventRead()).toBe(true);
			expect(first.acknowledged()).toBe(true);
			expect(archive.persistedEvents).toContainEqual({
				type: "execution.status",
				status: "completed",
			});
			expect(
				archive.persistedEvents
					.filter((event) => event.type === "text.delta")
					.map((event) => event.text)
					.join(""),
			).toContain("Pi checkpoint answer 1");
			const final = await stats();
			expect(final.modelRequests).toBe(requiredSequence);
			expect(submitted).toBe(requiredSequence);
			await writeFile(
				join(evidence, `pi-checkpoint-${boundary}.json`),
				JSON.stringify(
					{
						sourceCommit: env.WORKLOAD_SOURCE_COMMIT,
						hostDigest,
						initImage,
						originalUid,
						replacementUid: replacement.podUid,
						...(converted && {
							originalPvcUid: converted.originalPvcUid,
							archivePodUid: converted.archivePodUid,
							interruptedArchiveConfirms: converted.interruptedArchiveConfirms,
						}),
						restoredSequence: restore.sequence,
						confirmedHostRestore:
							replacement.observation.workspaceCheckpointRestore,
						restoredWorkspaceFileSha256: createHash("sha256")
							.update(restoredFile.stdout)
							.digest("hex"),
						requiredSequence,
						recoveredOutcome,
						terminalReplyDropped,
						modelRequests: final.modelRequests,
						turnSubmissions: submitted,
						archivedEvents: archive.persistedEvents.length,
						archivedExecutionStatus: first.h.state.executionStatus,
						terminalEventRead: first.terminalEventRead(),
						eventsAcknowledged: first.acknowledged(),
						recoveryErrors: recovery.errorCodes,
					},
					null,
					2,
				),
			);
		} finally {
			for (const h of harnesses) h.runtime.close();
			modelProxy?.kill();
			runtimeForward?.close();
			fixtureForward?.close();
			await kubectl("delete", "namespace", namespace, "--wait=true");
		}
	},
	540_000,
);
