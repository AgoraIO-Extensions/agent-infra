import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeBrowserCapabilityAssemblyV1 } from "@agent-infra/agent-runtime";
import {
	createWorkloadReadinessVerifierV1,
	createWorkloadReadinessVerifierV2,
	FakeRuntimeDriver,
	FileRuntimeStore,
	RuntimeHost,
	registeredSessionPodToken,
} from "@agent-infra/agent-runtime";
import type {
	BrowserCapabilityDeclarationV1,
	RuntimeBrowserCapabilityProbeEvidenceV1,
} from "@agent-infra/contracts/runtime";
import { KubeConfig } from "@kubernetes/client-node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createExecutionGrantVerifier } from "../../../packages/agent-runtime/src/grant.js";
import { catalogFixture } from "../../../packages/model-catalog/src/catalog.fixture.js";
import { createRuntimeHostApp } from "../../agent-runtime-host/src/app.js";
import * as browserReleaseAdmission from "./browser-release-admission.js";
import {
	workloadDesiredFixture,
	workloadTestPolicy,
} from "./kubernetes.fixture.js";
import { workloadResourceNameV1 } from "./kubernetes-runtime-adapter.js";
import { sessionSandboxServiceTokenV1 } from "./session-workload-adapter.js";
import {
	createProductionWorkloadWorkerOptionsV1,
	createWorkloadReadinessAuthorizationV1,
	createWorkloadRuntimeProbeV1,
	type ProductionWorkloadWorkerInputV1,
	WorkloadDeploymentErrorV1,
	type WorkloadRuntimeProbeAuthorizationV1,
} from "./workload-deployment.js";
import { workloadProbeIncompleteReasonV1 } from "./workload-probe-failure.js";
import {
	validateWorkloadRuntimeAuthV1,
	workloadRuntimeAuthEnvironmentV1,
} from "./workload-runtime-auth.js";

const keys = generateKeyPairSync("ed25519");
const wrapping = generateKeyPairSync("rsa", { modulusLength: 3072 });
const runtimeAuth = {
	workerId: "worker-a",
	grantKeyId: "probe-key",
	grantIssuer: "agent-platform",
	grantPublicKey: keys.publicKey
		.export({ format: "pem", type: "spki" })
		.toString(),
	serviceTokenSecret: { name: "runtime-transport", key: "token" },
};
const directories: string[] = [];
async function temporaryDirectory() {
	const directory = await mkdtemp(join(tmpdir(), "worker-deployment-"));
	directories.push(directory);
	return directory;
}
afterEach(async () => {
	await Promise.all(
		directories
			.splice(0)
			.map((directory) => rm(directory, { recursive: true, force: true })),
	);
});

function authorize(
	mutate?: (claims: Record<string, unknown>) => void,
): WorkloadRuntimeProbeAuthorizationV1 {
	const signer = createWorkloadReadinessAuthorizationV1({
		workerId: "worker-a",
		issuer: "agent-platform",
		keyId: runtimeAuth.grantKeyId,
		privateKey: keys.privateKey,
		serviceToken: "synthetic-runtime-transport",
	});
	if (!mutate) return signer;
	return {
		async authorize(input, signal) {
			const result = await signer.authorize(input, signal);
			const [header] = result.grant.token.split(".");
			const claims = JSON.parse(
				Buffer.from(
					result.grant.token.split(".")[1] ?? "",
					"base64url",
				).toString(),
			);
			mutate(claims);
			const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
			const unsigned = `${header}.${payload}`;
			return {
				...result,
				grant: {
					...result.grant,
					token: `${unsigned}.${sign(null, Buffer.from(unsigned), keys.privateKey).toString("base64url")}`,
				},
			};
		},
	};
}

function probeInput(signal = new AbortController().signal) {
	const desired = workloadDesiredFixture(2, "agent-a", "internal-only");
	return {
		agentId: desired.agentId,
		workloadRevision: desired.workloadRevision,
		fence: desired.fence,
		imageDigest: desired.imageDigest,
		baseUrl: `http://${workloadResourceNameV1(desired.agentId)}-probe.${workloadTestPolicy.namespace}.svc:${desired.service.port}`,
		manifest: desired.runtimeManifest,
		signal,
	};
}

describe("production Worker deployment", () => {
	async function input(
		server = "http://127.0.0.1:1",
	): Promise<ProductionWorkloadWorkerInputV1> {
		const directory = await temporaryDirectory();
		const config = new KubeConfig();
		config.loadFromOptions({
			clusters: [
				{ name: "owned", server, skipTLSVerify: true },
				{ name: "foreign", server: "https://foreign.invalid" },
			],
			users: [{ name: "worker", token: "synthetic-kubernetes-token" }],
			contexts: [
				{
					name: "kind-owned",
					cluster: "owned",
					user: "worker",
					namespace: workloadTestPolicy.namespace,
				},
				{ name: "foreign", cluster: "foreign", user: "worker" },
			],
			currentContext: "foreign",
		});
		const path = join(directory, "kubeconfig");
		await writeFile(path, config.exportConfig(), { mode: 0o600 });
		return {
			serviceToken: "synthetic-worker-service-token",
			databaseUrl: "postgresql://worker:synthetic@127.0.0.1/platform",
			workerId: "worker-a",
			kubernetes: {
				mode: "kubeconfig",
				path,
				context: "kind-owned",
				expectedServer: server,
			},
			policy: { ...workloadTestPolicy, runtimeAuth },
			registry: {
				endpoint: "https://registry.example.test",
				imageReferencePrefix: "registry.example.test",
				policy: { authorize: async () => ({ status: "rejected" }) },
			},
			admissionPolicyRef: "policy-a",
			registrySubjectRef: "worker-subject",
			keyring: {
				keys: [
					{
						keyVersion: "key-a",
						privateKeyPkcs8DerBase64: wrapping.privateKey
							.export({ format: "der", type: "pkcs8" })
							.toString("base64"),
					},
				],
			},
			modelCatalog: { load: async () => catalogFixture() },
			templateModelBindings: [],
			runtimeProbe: authorize(),
			runtimeFetch: fetch,
		};
	}
	it.each([
		[
			{
				templateId: "template-a",
				imageDigest: `sha256:${"a".repeat(64)}`,
				protocol: "openai-responses-v1",
			},
		],
		[
			{
				templateId: "template-a",
				imageDigest: `sha256:${"a".repeat(64)}`,
				driver: "fake",
				protocol: "openai-responses-v1",
			},
		],
		[
			{
				templateId: "template-a",
				imageDigest: `sha256:${"a".repeat(64)}`,
				driver: "claude",
				protocol: "openai-responses-v1",
			},
		],
	])(
		"rejects bad trusted Driver bindings before reading Kubernetes credentials (%#)",
		async (templateModelBindings) => {
			const deployment = await input();
			Object.defineProperty(deployment, "templateModelBindings", {
				value: templateModelBindings,
			});
			Object.defineProperty(deployment, "kubernetes", {
				get() {
					throw new Error("Kubernetes credentials must not be read");
				},
			});
			await expect(
				createProductionWorkloadWorkerOptionsV1(deployment),
			).rejects.toThrow("WORKER_CONFIGURATION_INVALID");
		},
	);
	it("validates an explicitly configured analysis policy before any workload dependency", async () => {
		const configured = await input();
		await expect(
			createProductionWorkloadWorkerOptionsV1({
				...configured,
				evaluation: {
					storage: {} as never,
					batchSize: 1,
					timeoutMs: 1000,
					loadAnalysisPolicy: async () => ({}) as never,
				},
			}),
		).rejects.toMatchObject({ code: "WORKER_CONFIGURATION_INVALID" });
	});

	it.each([undefined, false, true])(
		"passes retained PVC identity writes through production assembly (%s)",
		async (retainedPvcIdentityWrites) => {
			const options = await createProductionWorkloadWorkerOptionsV1({
				...(await input()),
				...(retainedPvcIdentityWrites === undefined
					? {}
					: { retainedPvcIdentityWrites }),
			});
			expect(options.retainedPvcIdentityWrites).toBe(
				retainedPvcIdentityWrites === true,
			);
		},
	);
	it("passes a validated deployment-owned file reconciliation adapter", async () => {
		const deployment = await input();
		const files = {
			storage: {
				scan: async () => ({ objects: [], cursor: null }),
				remove: async () => {},
			},
			batchSize: 10,
			orphanGraceMs: 60_000,
		} satisfies NonNullable<ProductionWorkloadWorkerInputV1["files"]>;
		const options = await createProductionWorkloadWorkerOptionsV1({
			...deployment,
			files,
		});
		expect(options.files).toBe(files);
	});
	it("resolves browser release files inside the mounted Worker role", async () => {
		const admission = vi.spyOn(
			browserReleaseAdmission,
			"createStandardBrowserReleaseAdmission",
		);
		try {
			const deployment = await input();
			const options = await createProductionWorkloadWorkerOptionsV1(deployment);
			expect(admission).toHaveBeenCalledWith(
				"file:///var/run/agent-infra/deployment/",
				deployment.policy.namespace,
				Date.now,
				undefined,
			);
			expect(options.readStandardBrowserRelease).toBe(
				admission.mock.results[0]?.value,
			);
		} finally {
			admission.mockRestore();
		}
	});
	it("passes only explicit validated dynamic registration policy and the approved adapter", async () => {
		const deployment = await input();
		expect(
			(await createProductionWorkloadWorkerOptionsV1(deployment))
				.connectionConsumerRegistration,
		).toBeUndefined();
		const policy = {
			schemaVersion: 1 as const,
			sourceNamespace: "controlled-production-worker",
			revision: "policy-1",
			callbackUrl: "https://platform.example.test/connection/callback",
			resource: "https://connection.example.test/mcp",
			scope: "mcp:tools",
		};
		const adapter = { register: vi.fn(), reconcile: vi.fn() };
		expect(
			(
				await createProductionWorkloadWorkerOptionsV1({
					...deployment,
					connectionConsumerRegistration: { policy, adapter },
				})
			).connectionConsumerRegistration,
		).toEqual({ policy, adapter });
		await expect(
			createProductionWorkloadWorkerOptionsV1({
				...deployment,
				connectionConsumerRegistration: {
					policy: { ...policy, sourceNamespace: "" },
				},
			}),
		).rejects.toMatchObject({ code: "WORKER_CONFIGURATION_INVALID" });
	});
	it("forwards separate apply and observe retry budgets", async () => {
		const deployment = await input();
		const options = await createProductionWorkloadWorkerOptionsV1({
			...deployment,
			maximumApplyAttempts: 600,
			maximumObserveAttempts: 12,
		});
		expect(options).toMatchObject({
			maximumApplyAttempts: 600,
			maximumObserveAttempts: 12,
		});
	});
	it.each([
		["maximumApplyAttempts", 0],
		["maximumObserveAttempts", 101],
	] as const)(
		"rejects invalid %s before Kubernetes access",
		async (key, value) => {
			const deployment = await input();
			Object.defineProperty(deployment, key, { value });
			Object.defineProperty(deployment, "kubernetes", {
				get() {
					throw new Error("Kubernetes credentials must not be read");
				},
			});
			await expect(
				createProductionWorkloadWorkerOptionsV1(deployment),
			).rejects.toThrow("WORKER_CONFIGURATION_INVALID");
		},
	);
	it("rejects malformed file reconciliation configuration before Kubernetes access", async () => {
		const deployment = await input();
		Object.defineProperty(deployment, "files", {
			value: { storage: {}, batchSize: 0, orphanGraceMs: 0 },
		});
		Object.defineProperty(deployment, "kubernetes", {
			get() {
				throw new Error("Kubernetes credentials must not be read");
			},
		});
		await expect(
			createProductionWorkloadWorkerOptionsV1(deployment),
		).rejects.toThrow("WORKER_CONFIGURATION_INVALID");
	});
	it("forwards the deployment-owned Skill materializer to Worker options", async () => {
		const deployment = await input();
		const materializer = {
			async materialize() {
				return { generationId: "a".repeat(64), skills: [] };
			},
		} satisfies NonNullable<
			ProductionWorkloadWorkerInputV1["skillMaterializer"]
		>;
		const options = await createProductionWorkloadWorkerOptionsV1({
			...deployment,
			skillMaterializer: materializer,
		});
		expect(options.skillMaterializer).toBe(materializer);
	});
	it("forwards the deployment-owned Workspace Snapshot resolver to Worker options", async () => {
		const deployment = await input();
		const resolver = async () => ({ inputs: [] as const });
		const options = await createProductionWorkloadWorkerOptionsV1({
			...deployment,
			workspaceSnapshotResolver: resolver,
		});
		expect(options.workspaceSnapshotResolver).toBe(resolver);
	});
	it("rejects a malformed Skill materializer before Kubernetes access", async () => {
		const deployment = await input();
		Object.defineProperty(deployment, "skillMaterializer", {
			value: { materialize: "not-a-function" },
		});
		Object.defineProperty(deployment, "kubernetes", {
			get() {
				throw new Error("Kubernetes credentials must not be read");
			},
		});
		await expect(
			createProductionWorkloadWorkerOptionsV1(deployment),
		).rejects.toThrow("WORKER_CONFIGURATION_INVALID");
	});

	it.each([
		[
			"a reserved default profile",
			{
				multiServiceResourceProfiles: [
					{
						profileId: "default",
						displayName: "Override",
						estimatedResources: {
							cpuMillicores: 100,
							memoryMiB: 128,
							storageGiB: 1,
						},
						resources: {
							requests: { cpu: "25m", memory: "32Mi" },
							limits: { cpu: "100m", memory: "128Mi" },
						},
					},
				],
			},
		],
		[
			"an invalid aggregate cap",
			{
				multiServiceResourceCap: {
					cpuMillicores: 0,
					memoryMiB: 1,
					storageGiB: 1,
				},
			},
		],
	])(
		"fails Worker assembly on %s in the multi-service resource policy",
		async (_label, change) => {
			const deployment = await input();
			await expect(
				createProductionWorkloadWorkerOptionsV1({
					...deployment,
					policy: { ...deployment.policy, ...change },
				}),
			).rejects.toThrow("WORKER_KUBERNETES_CONFIGURATION_INVALID");
		},
	);

	it.each([
		{ architecture: "amd64" },
		{ architecture: "amd64", legacyUnplaced: "keep" },
		{
			architecture: "amd64",
			legacyUnplaced: "reject",
			runtimeClassName: "runv",
		},
		{ architecture: "ppc64le", legacyUnplaced: "reject" },
	])(
		"fails Worker assembly on invalid Agent workload placement %j (#4351)",
		async (agentWorkloadPlacement) => {
			const deployment = await input();
			await expect(
				createProductionWorkloadWorkerOptionsV1({
					...deployment,
					policy: {
						...deployment.policy,
						agentWorkloadPlacement,
					} as typeof deployment.policy,
				}),
			).rejects.toThrow("WORKER_KUBERNETES_CONFIGURATION_INVALID");
		},
	);

	it("uses the explicitly selected namespace client rather than kubeconfig current-context", async () => {
		const requests: { url?: string; authorization?: string }[] = [];
		const server = createServer((request, response) => {
			requests.push({
				url: request.url,
				authorization: request.headers.authorization,
			});
			response.writeHead(200, { "content-type": "application/json" });
			response.end(
				JSON.stringify(
					request.url === "/api/v1"
						? {
								apiVersion: "v1",
								kind: "APIResourceList",
								groupVersion: "v1",
								resources: [
									{
										name: "pods",
										singularName: "pod",
										namespaced: true,
										kind: "Pod",
										verbs: ["list"],
									},
								],
							}
						: {
								apiVersion: "v1",
								kind: "PodList",
								metadata: {},
								items: [],
							},
				),
			);
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		try {
			const address = server.address();
			if (!address || typeof address === "string") throw new Error();
			const options = await createProductionWorkloadWorkerOptionsV1(
				await input(`http://127.0.0.1:${address.port}`),
			);
			await expect(
				options.client.list("Pod", "component=agent"),
			).resolves.toEqual([]);
			expect(requests).toEqual([
				{ url: "/api/v1", authorization: "Bearer synthetic-kubernetes-token" },
				{
					url: "/api/v1/namespaces/workload-test/pods?labelSelector=component%3Dagent",
					authorization: "Bearer synthetic-kubernetes-token",
				},
			]);
			expect(options).not.toHaveProperty("keyring");
			expect(options.skillMaterializer).toBeUndefined();
			expect(JSON.stringify(options.policy)).not.toContain("PRIVATE KEY");
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			);
		}
	});
	it("assembles the real catalog and model preflight with a separate credential transport", async () => {
		const deployment = await input();
		const modelFetch = vi.fn(
			async (_url: string | URL | Request, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body));
				return new Response(
					`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", model: body.model, reasoning: body.reasoning, output: [{ type: "function_call", name: "agent_infra_conformance", arguments: "{}", status: "completed" }] } })}\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		);
		const bindings = [
			{
				templateId: "template-a",
				imageDigest: `sha256:${"a".repeat(64)}`,
				driver: "codex" as const,
				protocol: "openai-responses-v1" as const,
			},
		];
		const registryFetch = vi.fn();
		const options = await createProductionWorkloadWorkerOptionsV1({
			...deployment,
			templateModelBindings: bindings,
			registry: { ...deployment.registry, fetch: registryFetch },
			modelFetch,
		});
		const binding = bindings[0];
		if (!binding) throw new Error("Expected trusted binding fixture");
		Object.assign(binding, { driver: "fake" });
		bindings.length = 0;
		expect(options.templateModelBindings[0]?.driver).toBe("codex");
		expect(Object.isFrozen(options.templateModelBindings)).toBe(true);
		expect(Object.isFrozen(options.templateModelBindings[0])).toBe(true);
		const signal = AbortSignal.timeout(1000);
		if (!options.modelCatalog || !options.modelAccess) throw new Error();
		const endpoint = await options.modelCatalog.resolve(
			{ endpointId: "endpoint-a", catalogRevision: "catalog-a" },
			{ signal },
		);
		await expect(
			options.modelAccess.validate(
				{
					endpoint,
					modelId: "model-a",
					reasoningLevels: ["medium"],
					credential: Buffer.from("synthetic-model-credential"),
				},
				{ signal },
			),
		).resolves.toBeUndefined();
		expect(modelFetch.mock.calls[0]?.[0]).toBe(
			"https://models.example.test/team-a/v1/responses",
		);
		expect(
			new Headers(modelFetch.mock.calls[0]?.[1]?.headers).get("authorization"),
		).toBe("Bearer synthetic-model-credential");
		expect(registryFetch).not.toHaveBeenCalled();
	});
	it.each([
		"context",
		"server",
		"namespace",
		"registry",
		"keyring",
		"probe",
		"aborted",
	])("rejects invalid %s with sanitized diagnostics", async (failure) => {
		const deployment = await input();
		if (deployment.kubernetes.mode !== "kubeconfig") throw new Error();
		const changed =
			failure === "context"
				? {
						...deployment,
						kubernetes: { ...deployment.kubernetes, context: "missing" },
					}
				: failure === "server"
					? {
							...deployment,
							kubernetes: {
								...deployment.kubernetes,
								expectedServer: "https://foreign.invalid",
							},
						}
					: failure === "namespace"
						? {
								...deployment,
								policy: {
									...deployment.policy,
									namespace: "another-namespace",
								},
							}
						: failure === "registry"
							? {
									...deployment,
									registry: {
										...deployment.registry,
										endpoint: "http://synthetic-credential@registry.invalid",
									},
								}
							: failure === "keyring"
								? {
										...deployment,
										keyring: {
											keys: [
												{
													keyVersion: "key-a",
													privateKeyPkcs8DerBase64: "synthetic-private-key",
												},
											],
										},
									}
								: failure === "probe"
									? {
											...deployment,
											runtimeProbe:
												undefined as unknown as WorkloadRuntimeProbeAuthorizationV1,
										}
									: deployment;
		await expect(
			createProductionWorkloadWorkerOptionsV1(
				changed,
				failure === "aborted" ? AbortSignal.abort() : undefined,
			),
		).rejects.toThrow(/^WORKER_[A-Z_]+$/);
	});
	it.each([
		"http://kubernetes.example",
		"https://worker:secret@kubernetes.example",
	])("rejects unsafe kubeconfig server URL %s", async (server) => {
		await expect(
			createProductionWorkloadWorkerOptionsV1(await input(server)),
		).rejects.toThrow("WORKER_KUBERNETES_CONFIGURATION_INVALID");
	});
});

describe("authenticated Workload Runtime probe", () => {
	it.each([
		["agent", undefined],
		["session", undefined],
		["session", "550e8400-e29b-41d4-a716-446655440000"],
	] as const)(
		"passes the admitted Browser declaration to the %s Host with registered Pod %s",
		async (scope, registeredPodUid) => {
			const directory = await temporaryDirectory();
			const base = probeInput();
			const candidate = scope === "session" && registeredPodUid !== undefined;
			const browserRelease = {
				kind: "standard" as const,
				validUntil: 4_102_444_800_000,
				...(candidate ? { candidateUserId: "scope-user" } : {}),
			};
			const grantIdentity = {
				workerId: runtimeAuth.workerId,
				agentId: base.agentId,
				workloadRevision: base.workloadRevision,
				fence: base.fence,
				imageDigest: base.imageDigest,
			};
			const verification = {
				binding: grantIdentity,
				publicKeys: new Map([[runtimeAuth.grantKeyId, keys.publicKey]]),
				expectedIssuer: runtimeAuth.grantIssuer,
			};
			const browserDeclaration: BrowserCapabilityDeclarationV1 = {
				schemaVersion: 1,
				capabilityVersion: 1,
				operations: ["navigate", "observe"],
				policy: {
					allowedOrigins: ["https://example.test/"],
					maxContexts: 1,
					maxTabs: 1,
					maxPages: 1,
					maxViewportWidth: 1280,
					maxViewportHeight: 720,
					maxConcurrentActions: 1,
					maxDownloads: 0,
					maxDownloadBytes: 0,
					maxUploadBytes: 0,
					maxScreenshotBytes: 1024,
					maxBrowserDurationMs: 60_000,
					maxRetainedProfileBytes: 100_000,
					navigationTimeoutMs: 15_000,
					actionTimeoutMs: 5_000,
					requireSideEffectConfirmation: true,
					allowUserHandoff: false,
				},
			};
			const browserProbe: RuntimeBrowserCapabilityProbeEvidenceV1 = {
				capabilityVersion: 1,
				operations: ["navigate", "observe"],
				provenance: {
					browser: "chromium",
					chromiumVersion: "153.0.8010.12",
					playwrightVersion: "1.63.0",
					imageDigest: base.imageDigest,
				},
				conformance: {
					schemaVersion: 1,
					receiptId: "browser-receipt",
					probeVersion: "browser-probe",
					verifiedAt: new Date().toISOString(),
					manifestDigest: base.imageDigest,
					evidenceHash: "b".repeat(64),
					operations: ["navigate", "observe"],
				},
				binding: {
					agentId: base.agentId,
					sessionId: "session-a",
					sessionGeneration: 1,
					resourceFence: base.fence,
					workloadRevision: base.workloadRevision,
					imageDigest: base.imageDigest,
				},
			};
			const driver = await FakeRuntimeDriver.open(
				join(directory, "driver.json"),
			);
			Object.assign(driver, {
				probeReadiness: () => driver.getCapabilities(),
			});
			let assembled: RuntimeBrowserCapabilityAssemblyV1 | undefined;
			const host = await RuntimeHost.open({
				...(scope === "session"
					? {
							runtimeDriverBinding: {
								template: "claude" as const,
								path: "paseo-sdk" as const,
								adapter: "claude-query" as const,
							},
						}
					: {}),
				probeBrowserCapability: async () => browserProbe,
				store: await FileRuntimeStore.open(join(directory, "host.json")),
				driver,
				grantValidation: { expectedIssuer: runtimeAuth.grantIssuer },
				readinessVerifier: createWorkloadReadinessVerifierV1({
					binding: {
						workerId: runtimeAuth.workerId,
						agentId: base.agentId,
						workloadRevision: base.workloadRevision,
						fence: base.fence,
						imageDigest: base.imageDigest,
					},
					publicKeys: new Map([[runtimeAuth.grantKeyId, keys.publicKey]]),
					expectedIssuer: runtimeAuth.grantIssuer,
				}),
				readinessVerifierV2: createWorkloadReadinessVerifierV2(verification),
				onBrowserCapabilityAssembly: (input) => {
					assembled = input;
				},
			});
			const sandboxId = "01451701-1234-4321-8765-000000000001";
			const app = createRuntimeHostApp({
				host,
				registeredPodUid,
				readinessWorkerId: runtimeAuth.workerId,
				readinessWorkerIdV2: runtimeAuth.workerId,
				serviceToken:
					scope === "session"
						? sessionSandboxServiceTokenV1(
								"synthetic-runtime-transport",
								workloadTestPolicy.namespace,
								sandboxId,
							)
						: "synthetic-runtime-transport",
				verifyGrant: createExecutionGrantVerifier(
					new Map([[runtimeAuth.grantKeyId, keys.publicKey]]),
				),
			});
			let discardResponse = false;
			let rejectBeforeSigning = false;
			const beforeSign = vi.fn(() => {
				if (rejectBeforeSigning) throw new Error("the decision expired");
			});
			const confirmed = vi.fn();
			const sending = vi.fn(() => confirmed);
			const upstream = vi.fn(
				async (url: URL | Request | string, init?: RequestInit) => {
					const response = await app.request(String(url), init);
					if (discardResponse)
						throw new Error("response lost past RuntimeHost");
					return response;
				},
			);
			const probe = createWorkloadRuntimeProbeV1({
				namespace: workloadTestPolicy.namespace,
				workerId: runtimeAuth.workerId,
				authorization: authorize(),
				fetch: upstream,
			});
			const baseUrl = `http://sandbox-${sandboxId}.${workloadTestPolicy.namespace}.svc:${base.manifest.service.port}`;
			// A cold Session launch takes longer than the 10s Agent probe.
			using deadlines = vi.spyOn(AbortSignal, "timeout");
			const probeCase = {
				...base,
				...(scope === "session"
					? {
							baseUrl,
							sessionSandboxId: sandboxId,
							registeredSessionPodUid: registeredPodUid,
						}
					: {}),
				browserBinding: browserProbe.binding,
				browserRelease,
				...(candidate
					? {
							candidateReadinessDecision: {
								assertCurrent: beforeSign,
								sent: sending,
							},
						}
					: {}),
				manifest: {
					...base.manifest,
					capabilities: {
						modelSelection: false,
						attachments: false,
						resultFiles: false,
						connection: false,
						supplementaryInstruction: false,
						browser: browserDeclaration,
					},
				},
			};
			await expect(probe(probeCase)).resolves.toMatchObject({
				capabilities: { browser: browserProbe },
			});
			expect(
				deadlines.mock.calls.filter(
					([ms]) => ms === (scope === "session" ? 25_000 : 10_000),
				),
			).toHaveLength(2);
			expect(assembled).toEqual({
				declaration: browserDeclaration,
				browserRelease,
				binding: browserProbe.binding,
				manifestDigest: base.imageDigest,
				probe: browserProbe,
			});
			if (candidate) {
				expect(beforeSign).toHaveBeenCalledOnce();
				expect(sending).toHaveBeenCalledOnce();
				expect(confirmed).toHaveBeenCalledOnce();
				discardResponse = true;
				await expect(probe(probeCase)).rejects.toThrow();
				expect(sending).toHaveBeenCalledTimes(2);
				expect(confirmed).toHaveBeenCalledOnce();
				expect(upstream).toHaveBeenCalledTimes(2);
				rejectBeforeSigning = true;
				await expect(probe(probeCase)).rejects.toThrow();
				expect(sending).toHaveBeenCalledTimes(2);
				expect(upstream).toHaveBeenCalledTimes(2);
				rejectBeforeSigning = false;
				discardResponse = false;

				const originalToken = registeredSessionPodToken(
					sessionSandboxServiceTokenV1(
						"synthetic-runtime-transport",
						workloadTestPolicy.namespace,
						sandboxId,
					),
					registeredPodUid,
				);
				const receiptAt = Date.now();
				const archiveSession = { sandboxId, serviceToken: originalToken };
				await expect(
					probe({
						...base,
						baseUrl,
						archiveSession: {
							...archiveSession,
							minimumIssuedAt: receiptAt + 60_000,
						},
					}),
				).rejects.toThrow();
				await expect(
					probe({
						...base,
						baseUrl,
						archiveSession: { ...archiveSession, minimumIssuedAt: receiptAt },
					}),
				).resolves.toMatchObject({ core: "passed" });
				await expect(
					probe({
						...base,
						baseUrl,
						archiveSession: {
							...archiveSession,
							serviceToken: registeredSessionPodToken(
								sessionSandboxServiceTokenV1(
									"synthetic-runtime-transport",
									workloadTestPolicy.namespace,
									sandboxId,
								),
								"550e8400-e29b-41d4-a716-446655440001",
							),
							minimumIssuedAt: receiptAt,
						},
					}),
				).rejects.toThrow();
				expect(assembled).toMatchObject({
					browserRelease,
					binding: browserProbe.binding,
				});
			}
			await host.close();
		},
	);
	it.each([
		["success", null, 200, null, 1],
		["service token", "http", 401, "service_authentication", 0],
		["untrusted trace", "http", 401, "service_authentication", 0],
		["throwing loggers", "http", 403, "binding", 0],
		["grant binding", "http", 403, "binding", 0],
		["grant signature", "http", 403, "signature", 0],
		["grant issuer", "http", 403, "grant", 0],
		["grant validity", "http", 403, "validity", 0],
		["native probe failure", "http", 503, null, 1],
		["body read failure", "response_read", 200, null, 1],
		["invalid JSON", "response_format", 200, null, 1],
		["invalid schema", "response_schema", 200, null, 1],
		["wrong response binding", "response_binding", 200, null, 1],
		["transport failure", "transport", null, null, 0],
		["unclassified transport", "transport", null, null, 0],
		["authorization failure", "authorization", null, null, 0],
		["invalid origin", "preflight", null, null, 0],
		["already aborted", "preflight", null, null, 0],
	] as const)(
		"records the real RuntimeHost readiness exchange for %s",
		async (scenario, phase, httpStatus, hostReason, nativeProbes) => {
			const reason =
				scenario === "transport failure"
					? "connection"
					: scenario === "already aborted"
						? "timeout"
						: httpStatus === 503
							? "unavailable"
							: "response";
			const requests =
				phase === "preflight" || phase === "authorization" ? 0 : 1;
			const publicCodes = {
				401: "RUNTIME_SERVICE_UNAUTHORIZED",
				403: "RUNTIME_READINESS_GRANT_INVALID",
				503: "RUNTIME_READINESS_UNAVAILABLE",
			};
			const publicCode =
				httpStatus === null || httpStatus === 200
					? undefined
					: publicCodes[httpStatus];
			const directory = await temporaryDirectory();
			const driver = await FakeRuntimeDriver.open(
				join(directory, "driver.json"),
			);
			const canary = "private-material-must-not-appear";
			const coreProbe = vi.fn(async () => {
				if (scenario === "native probe failure") throw new Error(canary);
				return driver.getCapabilities();
			});
			const execute = vi.spyOn(driver, "execute");
			const agentId = `agent_${"ab".repeat(32)}`;
			const input = probeInput();
			const target = {
				...input,
				agentId,
				workloadRevision: 1,
				fence: 1,
				baseUrl: `http://${workloadResourceNameV1(agentId)}-probe.${workloadTestPolicy.namespace}.svc:3003`,
				manifest: {
					...input.manifest,
					service: { port: 3003 },
				},
			};
			const host = await RuntimeHost.open({
				readinessVerifier: createWorkloadReadinessVerifierV1({
					binding: {
						workerId: "worker-a",
						agentId,
						workloadRevision: target.workloadRevision,
						fence:
							scenario === "grant binding" || scenario === "throwing loggers"
								? 2
								: target.fence,
						imageDigest: target.imageDigest,
					},
					publicKeys:
						scenario === "grant signature"
							? new Map()
							: new Map([[runtimeAuth.grantKeyId, keys.publicKey]]),
					expectedIssuer:
						scenario === "grant issuer"
							? "another-readiness-issuer"
							: runtimeAuth.grantIssuer,
					...(scenario === "grant validity" ? { now: () => 0 } : {}),
				}),
				store: await FileRuntimeStore.open(join(directory, "host.json")),
				driver: Object.assign(driver, { probeReadiness: coreProbe }),
				grantValidation: { expectedIssuer: runtimeAuth.grantIssuer },
			});
			const hostLog = vi.fn(() => {
				if (scenario === "throwing loggers") throw new Error(canary);
			});
			const workerLog = vi.fn((_message: string) => {
				if (scenario === "throwing loggers") throw new Error(canary);
			});
			try {
				const app = createRuntimeHostApp({
					host,
					logDiagnostic: hostLog,
					readinessWorkerId: "worker-a",
					serviceToken: "synthetic-runtime-transport",
					verifyGrant: createExecutionGrantVerifier(
						new Map([[runtimeAuth.grantKeyId, keys.publicKey]]),
					),
				});
				expect((await app.request("/healthz")).status).toBe(200);
				let observedStatus: number | undefined;
				let observedCode: string | undefined;
				let grant: string | undefined;
				const fetcher = vi.fn(
					async (url: string | URL | Request, init?: RequestInit) => {
						if (scenario === "transport failure")
							throw Object.assign(new Error(canary), { code: "ECONNREFUSED" });
						if (scenario === "unclassified transport") throw new Error(canary);
						grant = JSON.parse(String(init?.body)).grant.token;
						const headers = new Headers(init?.headers);
						if (scenario === "untrusted trace")
							headers.set("x-trace-id", canary);
						const response = await app.request(String(url), {
							...init,
							headers,
						});
						observedStatus = response.status;
						if (!response.ok) {
							const failure = (await response.clone().json()) as {
								code: string;
							};
							observedCode = failure.code;
						}
						if (scenario === "body read failure")
							return new Response(
								new ReadableStream({
									start(controller) {
										controller.error(new Error(canary));
									},
								}),
							);
						if (scenario === "invalid JSON") return new Response(canary);
						if (scenario === "invalid schema")
							return Response.json({ private: canary });
						if (scenario === "wrong response binding") {
							const payload = (await response.json()) as Record<
								string,
								unknown
							>;
							return Response.json({ ...payload, fence: 2 });
						}
						return response;
					},
				);
				const authorization: WorkloadRuntimeProbeAuthorizationV1 = {
					async authorize(input, signal) {
						if (scenario === "authorization failure") throw new Error(canary);
						const signed = await authorize().authorize(input, signal);
						return scenario === "service token" ||
							scenario === "untrusted trace"
							? { ...signed, serviceToken: canary }
							: signed;
					},
				};
				const probe = createWorkloadRuntimeProbeV1({
					namespace: workloadTestPolicy.namespace,
					workerId: "worker-a",
					authorization,
					fetch: fetcher,
					log: workerLog,
				});
				const pending = probe({
					...target,
					...(scenario === "invalid origin"
						? { baseUrl: "http://wrong.invalid" }
						: {}),
					...(scenario === "already aborted"
						? { signal: AbortSignal.abort() }
						: {}),
				});
				if (phase === null) {
					await expect(pending).resolves.toEqual({
						core: "passed",
						capabilities: {
							modelSelection: true,
							attachments: true,
							resultFiles: true,
							connection: true,
							supplementaryInstruction: true,
						},
					});
					expect(workerLog).not.toHaveBeenCalled();
				} else {
					await expect(pending).rejects.toThrow("WORKER_RUNTIME_PROBE_FAILED");
					expect(
						workloadProbeIncompleteReasonV1(
							await pending.catch((error) => error),
						),
					).toBe(reason === "response" ? undefined : reason);
					const entries = workerLog.mock.calls.map(([line]) =>
						JSON.parse(line),
					);
					const traceId = entries[0]?.traceId;
					expect(traceId).toMatch(/^[0-9a-f-]{36}$/);
					expect(entries).toEqual([
						{
							service: "platform-worker",
							code: "WORKLOAD_READINESS_PROBE_FAILED",
							agentId,
							workloadRevision: 1,
							traceId,
							phase,
							reason,
							...(httpStatus === null ? {} : { httpStatus }),
						},
					]);
					if (requests)
						expect(traceId).toBe(
							new Headers(fetcher.mock.lastCall?.[1]?.headers).get(
								"x-trace-id",
							),
						);
					expect(hostLog.mock.calls).toEqual(
						hostReason === null
							? []
							: [
									[
										{
											service: "agent-runtime-host",
											code: "RUNTIME_READINESS_AUTHORIZATION_DENIED",
											reason: hostReason,
											path: "/internal/runtime/v1/readiness",
											...(scenario === "untrusted trace" ? {} : { traceId }),
										},
									],
								],
					);
				}
				if (phase === null) expect(hostLog).not.toHaveBeenCalled();
				expect(observedStatus).toBe(httpStatus ?? undefined);
				expect(observedCode).toBe(publicCode ?? undefined);
				expect(fetcher).toHaveBeenCalledTimes(requests);
				if (requests)
					expect(fetcher.mock.lastCall?.[1]?.redirect).toBe("error");
				expect(coreProbe).toHaveBeenCalledTimes(nativeProbes);
				expect(execute).not.toHaveBeenCalled();
				const logs = JSON.stringify({
					worker: workerLog.mock.calls,
					host: hostLog.mock.calls,
				});
				expect(logs).not.toContain(canary);
				expect(logs).not.toContain("synthetic-runtime-transport");
				if (grant) expect(logs).not.toContain(grant);
			} finally {
				await host.close();
			}
		},
	);
	it.each(["scope", "agent", "audience", "attachments"])(
		"rejects a probe grant with a foreign %s before transport",
		async (failure) => {
			const fetcher = vi.fn();
			const authorization = authorize((claims) => {
				if (failure === "scope") claims.purpose = "turn.submit";
				if (failure === "agent") claims.agentId = "agent-b";
				if (failure === "audience") claims.audience = "connection_api";
				if (failure === "attachments")
					claims.attachments = [
						{ attachmentId: "other", operations: ["read"] },
					];
			});
			const probe = createWorkloadRuntimeProbeV1({
				namespace: workloadTestPolicy.namespace,
				workerId: "worker-a",
				authorization,
				fetch: fetcher,
			});
			await expect(probe(probeInput())).rejects.toThrow(
				"WORKER_RUNTIME_PROBE_FAILED",
			);
			expect(fetcher).not.toHaveBeenCalled();
		},
	);
	it("rejects an alternate Agent service before acquiring transport credentials", async () => {
		const authorization = { authorize: vi.fn() };
		const probe = createWorkloadRuntimeProbeV1({
			namespace: workloadTestPolicy.namespace,
			workerId: "worker-a",
			authorization,
		});
		await expect(
			probe({
				...probeInput(),
				baseUrl: "http://another-agent.workload-test.svc:8080",
			}),
		).rejects.toThrow("WORKER_RUNTIME_PROBE_FAILED");
		expect(authorization.authorize).not.toHaveBeenCalled();
	});
	it.each([
		"oversize",
		"malformed",
		"redirect",
		"authorization-stall",
		"body-stall",
	])("fails closed for %s", async (failure) => {
		const abort = new AbortController();
		const authorization =
			failure === "authorization-stall"
				? { authorize: () => new Promise<never>(() => {}) }
				: authorize();
		const fetcher = async () =>
			failure === "redirect"
				? new Response(null, {
						status: 302,
						headers: { location: "https://foreign.invalid" },
					})
				: failure === "oversize"
					? new Response("x".repeat(65_537))
					: failure === "body-stall"
						? new Response(new ReadableStream())
						: new Response('{"schemaVersion":1,"capabilities":{}}');
		const probe = createWorkloadRuntimeProbeV1({
			namespace: workloadTestPolicy.namespace,
			workerId: "worker-a",
			authorization,
			fetch: fetcher,
		});
		const pending = probe(probeInput(abort.signal));
		const expectation = expect(pending).rejects.toThrow(
			"WORKER_RUNTIME_PROBE_FAILED",
		);
		if (failure.endsWith("stall")) setTimeout(() => abort.abort(), 10);
		await expectation;
		// Only an expired bound counts as a probe that did not complete (#2046).
		expect(
			workloadProbeIncompleteReasonV1(await pending.catch((error) => error)),
		).toBe(failure.endsWith("stall") ? "timeout" : undefined);
	});
	it.each([
		[503, "unavailable"],
		[500, "unavailable"],
		[401, undefined],
		[404, undefined],
	] as const)(
		"classifies a readiness answer with status %s (#2252)",
		async (status, expected) => {
			const probe = createWorkloadRuntimeProbeV1({
				namespace: workloadTestPolicy.namespace,
				workerId: "worker-a",
				authorization: authorize(),
				fetch: async () => new Response("{}", { status }),
			});
			const error = await probe(probeInput()).catch((caught) => caught);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toContain("WORKER_RUNTIME_PROBE_FAILED");
			// 5xx 是暂时性故障，按阈值容忍；其余异常应答仍立即失败（#2046）。
			expect(workloadProbeIncompleteReasonV1(error)).toBe(expected);
		},
	);
	it("marks a readiness transport that never connected as incomplete (#2046)", async () => {
		const probe = createWorkloadRuntimeProbeV1({
			namespace: workloadTestPolicy.namespace,
			workerId: "worker-a",
			authorization: authorize(),
			fetch: async () => {
				throw new TypeError("fetch failed", {
					cause: Object.assign(new Error("connect"), {
						code: "UND_ERR_CONNECT_TIMEOUT",
					}),
				});
			},
		});
		const error = await probe(probeInput()).catch((caught) => caught);
		expect(error).toBeInstanceOf(WorkloadDeploymentErrorV1);
		expect(workloadProbeIncompleteReasonV1(error)).toBe("timeout");
	});
});

describe("deployment Runtime authentication material", () => {
	it("injects only public verification material and the token Secret reference with exact Agent/PVC binding", () => {
		validateWorkloadRuntimeAuthV1(runtimeAuth);
		const desired = workloadDesiredFixture();
		const env = workloadRuntimeAuthEnvironmentV1(runtimeAuth, desired);
		expect(
			env.find((entry) => entry.name === "AGENT_INFRA_RUNTIME_SERVICE_TOKEN"),
		).toEqual({
			name: "AGENT_INFRA_RUNTIME_SERVICE_TOKEN",
			valueFrom: {
				secretKeyRef: {
					name: "runtime-transport",
					key: "token",
					optional: false,
				},
			},
		});
		expect(
			env.find((entry) => entry.name === "AGENT_INFRA_RUNTIME_AGENT_ID")?.value,
		).toBe(desired.agentId);
		expect(
			env.find((entry) => entry.name === "AGENT_INFRA_RUNTIME_DATA_DIR")?.value,
		).toBe("/workspace/runtime");
		expect(JSON.stringify(env)).not.toContain("PRIVATE KEY");
	});
	it("rejects private keys and arbitrary extra deployment fields", () => {
		expect(() =>
			validateWorkloadRuntimeAuthV1({
				...runtimeAuth,
				grantPublicKey: `${runtimeAuth.grantPublicKey}\n${keys.privateKey.export({ format: "pem", type: "pkcs8" })}`,
			}),
		).toThrow();
		expect(() =>
			validateWorkloadRuntimeAuthV1({
				...runtimeAuth,
				grantPublicKey: keys.privateKey
					.export({ format: "pem", type: "pkcs8" })
					.toString(),
			}),
		).toThrow();
		expect(() =>
			validateWorkloadRuntimeAuthV1({
				...runtimeAuth,
				privateKey: "synthetic-private-key",
			} as typeof runtimeAuth),
		).toThrow();
	});
});
