import {
	createPrivateKey,
	type KeyObject,
	randomUUID,
	sign,
} from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { registeredSessionPodToken } from "@agent-infra/agent-runtime";
import {
	BrowserReleaseCandidateV1Schema,
	PI_BROWSER_SESSION_READINESS_TIMEOUT_MS,
	WorkloadReadinessGrantClaimsV1Schema,
	WorkloadReadinessGrantClaimsV2Schema,
	type WorkloadReadinessGrantV1,
	type WorkloadReadinessGrantV2,
	WorkloadReadinessRequestBindingV1Schema,
	WorkloadReadinessRequestBindingV2Schema,
	type WorkloadReadinessRequestV1,
	WorkloadReadinessRequestV1Schema,
	type WorkloadReadinessRequestV2,
	WorkloadReadinessRequestV2Schema,
	WorkloadReadinessResponseV1Schema,
	WorkloadReadinessResponseV2Schema,
	workloadReadinessV2Path,
} from "@agent-infra/contracts/runtime";
import { createOciImageRegistryAdapterV1 } from "@agent-infra/image-registry";
import {
	createDeploymentModelCatalogAdapterV1,
	createModelAccessValidatorV1,
	readClaudePaseoCandidateBindingV1,
	readInstalledPaseoStdioCandidateV1,
	validateStandardTemplateModelBindingsV1,
} from "@agent-infra/model-catalog";
import {
	captureConnectionConsumerRegistrationPolicyV1,
	parseEvaluationAnalysisPolicyV1,
	parseWorkloadExecutionCapacityV1,
	workloadResourceConfigurationHashV1,
} from "@agent-infra/platform-core";
import { createWorkloadSecretKeyringDecryptorV1 } from "@agent-infra/secret-store/worker";
import { KubeConfig } from "@kubernetes/client-node";
import { createStandardBrowserReleaseAdmission } from "./browser-release-admission.js";
import { createWorkerKubernetesClientV1 } from "./kubernetes-client.js";
import {
	createKubernetesRuntimeAdapterV1,
	workloadResourceNameV1,
} from "./kubernetes-runtime-adapter.js";
import { runtimeFetch as inClusterRuntimeFetch } from "./runtime-transport.js";
import { sessionSandboxServiceTokenV1 } from "./session-workload-adapter.js";
import {
	readInstalledWorkerTemplateReleaseV1,
	type WorkerSingleAgentReadinessTransportV1,
	type WorkerSingleAgentTemplateReleaseInputV1,
} from "./single-agent-template-binding.js";
import {
	isTransientProbeStatusV1,
	WorkloadProbeIncompleteErrorV1,
	workloadProbeIncompleteReasonV1,
} from "./workload-probe-failure.js";
import type { WorkloadBrowserBindingResolverV1 } from "./workload-runtime.js";
import type { PlatformWorkloadWorkerOptionsV1 } from "./workload-worker.js";

type ProbeRequest = Omit<WorkloadReadinessRequestV1, "grant">;
type ProbeRequestV2 = Omit<WorkloadReadinessRequestV2, "grant">;

export interface WorkloadRuntimeProbeAuthorizationV1 {
	/** The deployment signs only this probe, never a task or tool authorization. */
	authorize(
		input: {
			readonly request: ProbeRequest;
		},
		signal: AbortSignal,
	): Promise<{
		readonly serviceToken: string;
		readonly grant: WorkloadReadinessGrantV1;
	}>;
	authorizeV2?(
		input: { readonly request: ProbeRequestV2 },
		signal: AbortSignal,
	): Promise<{
		readonly serviceToken: string;
		readonly grant: WorkloadReadinessGrantV2;
	}>;
}

export interface ProductionWorkloadWorkerInputV1 {
	readonly paseoStdioCandidateTarget?: unknown;
	/** Deployment-owned service token retained in Worker memory for Codex boundary attestations. */
	readonly serviceToken: string;
	readonly databaseUrl: string;
	readonly connectionConsumerRegistration?: PlatformWorkloadWorkerOptionsV1["connectionConsumerRegistration"];
	readonly workerId: string;
	readonly kubernetes:
		| { readonly mode: "in-cluster" }
		| {
				readonly mode: "kubeconfig";
				readonly path: string;
				readonly context: string;
				readonly expectedServer: string;
		  };
	readonly policy: PlatformWorkloadWorkerOptionsV1["policy"];
	readonly registry: Parameters<typeof createOciImageRegistryAdapterV1>[0];
	readonly admissionPolicyRef: string;
	readonly registrySubjectRef: string;
	readonly keyring: Parameters<
		typeof createWorkloadSecretKeyringDecryptorV1
	>[0];
	readonly modelCatalog: Parameters<
		typeof createDeploymentModelCatalogAdapterV1
	>[0];
	readonly templateModelBindings: PlatformWorkloadWorkerOptionsV1["templateModelBindings"];
	readonly singleAgentTemplateRelease?: WorkerSingleAgentTemplateReleaseInputV1;
	readonly singleAgentReadiness?: WorkerSingleAgentReadinessTransportV1;
	readonly executionCapacityProfiles?: PlatformWorkloadWorkerOptionsV1["executionCapacityProfiles"];
	readonly sdkSessionWriteApprovals?: PlatformWorkloadWorkerOptionsV1["sdkSessionWriteApprovals"];
	/** Deployment-owned ObjectStorage adapter used by the bounded reconciliation worker. */
	readonly files?: PlatformWorkloadWorkerOptionsV1["files"];
	readonly evaluationScoring?: PlatformWorkloadWorkerOptionsV1["evaluationScoring"];
	readonly evaluation?: PlatformWorkloadWorkerOptionsV1["evaluation"];
	/** Deployment-owned immutable Skill materializer; no caller paths or URLs cross this boundary. */
	readonly skillMaterializer?: PlatformWorkloadWorkerOptionsV1["skillMaterializer"];
	/** Server-owned resolver for persisted Workspace Snapshot bindings. */
	readonly workspaceSnapshotResolver?: PlatformWorkloadWorkerOptionsV1["workspaceSnapshotResolver"];
	readonly runtimeModelVersion?: PlatformWorkloadWorkerOptionsV1["runtimeModelVersion"];
	readonly runtimeProbe: WorkloadRuntimeProbeAuthorizationV1;
	/** Server-resolved binding for the current Session-owned Browser Sandbox. */
	readonly browserBinding?: WorkloadBrowserBindingResolverV1;
	/** Separate transports keep registry authentication out of model and Runtime requests. */
	readonly modelFetch?: typeof fetch;
	readonly runtimeFetch?: typeof fetch;
	readonly pollIntervalMs?: number;
	readonly maximumAttempts?: number;
	readonly certificateReconciliationWrites?: boolean;
	readonly retainedPvcIdentityWrites?: boolean;
	/** Separate budget for resource creation and image/PVC readiness. */
	readonly maximumApplyAttempts?: number;
	/** Separate budget for health/readiness observation after apply. */
	readonly maximumObserveAttempts?: number;
	readonly probeFailureThreshold?: number;
	/** Defaults to 30 minutes; null disables automatic idle reclaim. */
	readonly idleSandboxReclaimAfterMs?: number | null;
	readonly log?: (message: string) => void;
}

export class WorkloadDeploymentErrorV1 extends Error {
	constructor(
		readonly code:
			| "WORKER_CONFIGURATION_INVALID"
			| "WORKER_KUBERNETES_CONFIGURATION_INVALID"
			| "WORKER_REGISTRY_CONFIGURATION_INVALID"
			| "WORKER_SECRET_KEYRING_INVALID"
			| "WORKER_RUNTIME_PROBE_FAILED",
		options?: ErrorOptions,
	) {
		super(code, options);
	}
}

export async function createProductionWorkloadWorkerOptionsV1(
	input: ProductionWorkloadWorkerInputV1,
	signal: AbortSignal = new AbortController().signal,
): Promise<PlatformWorkloadWorkerOptionsV1> {
	let stage: WorkloadDeploymentErrorV1["code"] = "WORKER_CONFIGURATION_INVALID";
	try {
		signal.throwIfAborted();
		const connectionConsumerRegistration =
			input.connectionConsumerRegistration === undefined
				? undefined
				: {
						...input.connectionConsumerRegistration,
						policy: captureConnectionConsumerRegistrationPolicyV1(
							input.connectionConsumerRegistration.policy,
						),
					};
		if (input.evaluation?.loadAnalysisPolicy)
			parseEvaluationAnalysisPolicyV1(
				await input.evaluation.loadAnalysisPolicy(),
			);
		if (
			![
				input.workerId,
				input.admissionPolicyRef,
				input.registrySubjectRef,
			].every(
				(value) =>
					typeof value === "string" &&
					value.length > 0 &&
					value.length <= 256 &&
					[...value].every((character) => character.charCodeAt(0) >= 32),
			) ||
			!["postgres:", "postgresql:"].includes(
				new URL(input.databaseUrl).protocol,
			) ||
			!Array.isArray(input.templateModelBindings) ||
			(input.runtimeModelVersion !== undefined &&
				input.runtimeModelVersion !== 4) ||
			(input.runtimeModelVersion === 4 &&
				process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") ||
			(input.maximumApplyAttempts !== undefined &&
				(!Number.isSafeInteger(input.maximumApplyAttempts) ||
					input.maximumApplyAttempts < 1)) ||
			(input.maximumObserveAttempts !== undefined &&
				(!Number.isSafeInteger(input.maximumObserveAttempts) ||
					input.maximumObserveAttempts < 1 ||
					input.maximumObserveAttempts > 100)) ||
			typeof input.modelCatalog?.load !== "function" ||
			typeof input.runtimeProbe?.authorize !== "function" ||
			!input.policy.runtimeAuth ||
			input.policy.runtimeAuth.workerId !== input.workerId ||
			(input.files !== undefined &&
				(!Number.isSafeInteger(input.files.batchSize) ||
					input.files.batchSize < 1 ||
					input.files.batchSize > 100 ||
					!Number.isSafeInteger(input.files.orphanGraceMs) ||
					input.files.orphanGraceMs < 1 ||
					typeof input.files.storage?.scan !== "function" ||
					typeof input.files.storage?.remove !== "function")) ||
			(input.skillMaterializer !== undefined &&
				typeof input.skillMaterializer?.materialize !== "function") ||
			(input.idleSandboxReclaimAfterMs !== undefined &&
				input.idleSandboxReclaimAfterMs !== null &&
				(!Number.isSafeInteger(input.idleSandboxReclaimAfterMs) ||
					input.idleSandboxReclaimAfterMs < 1 ||
					input.idleSandboxReclaimAfterMs > 30 * 24 * 60 * 60 * 1000))
		)
			throw new Error();
		const templateModelBindings = validateStandardTemplateModelBindingsV1(
			input.templateModelBindings,
		);
		stage = "WORKER_KUBERNETES_CONFIGURATION_INVALID";
		const config = new KubeConfig();
		if (input.kubernetes.mode === "in-cluster") config.loadFromCluster();
		else if (input.kubernetes.mode === "kubeconfig") {
			const source = input.kubernetes;
			if (!isAbsolute(source.path) || !source.context || !source.expectedServer)
				throw new Error();
			const expectedServer = new URL(source.expectedServer);
			const loopback =
				expectedServer.hostname === "127.0.0.1" ||
				expectedServer.hostname === "[::1]" ||
				expectedServer.hostname === "::1";
			if (
				(expectedServer.protocol !== "https:" &&
					!(expectedServer.protocol === "http:" && loopback)) ||
				expectedServer.username ||
				expectedServer.password
			)
				throw new Error();
			config.loadFromString(
				await readFile(source.path, { encoding: "utf8", signal }),
			);
			const context = config
				.getContexts()
				.find((entry) => entry.name === source.context);
			if (
				!context ||
				(context.namespace && context.namespace !== input.policy.namespace)
			)
				throw new Error();
			config.setCurrentContext(context.name);
			if (config.getCurrentCluster()?.server !== source.expectedServer)
				throw new Error();
		} else throw new Error();
		signal.throwIfAborted();
		const client = createWorkerKubernetesClientV1(
			input.policy.namespace,
			config,
		);
		// Validate deployment policy before opening a database or making Kubernetes changes.
		createKubernetesRuntimeAdapterV1({
			client,
			policy: input.policy,
			probe: async () => false,
		});
		stage = "WORKER_REGISTRY_CONFIGURATION_INVALID";
		const registry = createOciImageRegistryAdapterV1(input.registry);
		stage = "WORKER_SECRET_KEYRING_INVALID";
		const decryptor = createWorkloadSecretKeyringDecryptorV1(input.keyring);
		stage = "WORKER_CONFIGURATION_INVALID";
		const modelCatalog = createDeploymentModelCatalogAdapterV1(
			input.modelCatalog,
		);
		const modelAccess = createModelAccessValidatorV1({
			fetch: input.modelFetch,
		});
		const runtimeFetch = input.runtimeFetch;
		const probeRuntime = createWorkloadRuntimeProbeV1({
			namespace: input.policy.namespace,
			workerId: input.workerId,
			authorization: input.runtimeProbe,
			fetch: runtimeFetch,
			log: input.log ?? console.info,
			...(input.browserBinding ? { browserBinding: input.browserBinding } : {}),
		});
		signal.throwIfAborted();
		const roleDirectory = "file:///var/run/agent-infra/deployment/";
		const claudePaseoCandidate =
			await readClaudePaseoCandidateBindingV1(roleDirectory);
		if (claudePaseoCandidate) {
			const { target, scope, capacity } = claudePaseoCandidate;
			const raw = BrowserReleaseCandidateV1Schema.parse(
				JSON.parse(
					await readFile(
						new URL("browser-conformance-candidate.json", roleDirectory),
						"utf8",
					),
				),
			);
			const approved = parseWorkloadExecutionCapacityV1(capacity);
			if (
				scope.namespace !== input.policy.namespace ||
				!isDeepStrictEqual(raw, { ...scope, claudePaseo: target }) ||
				approved.imageDigest !== target.imageDigest ||
				approved.resourceProfileRef !== input.policy.resourceProfileRef ||
				approved.maximumConcurrentExecutions !== 1 ||
				approved.resourceConfigurationHash !==
					workloadResourceConfigurationHashV1(input.policy)
			)
				throw new Error("CLAUDE_PASEO_CANDIDATE_BINDING_INVALID");
		}
		const paseoStdio = await readInstalledPaseoStdioCandidateV1(
			roleDirectory,
			claudePaseoCandidate,
			input.paseoStdioCandidateTarget,
		);
		if (
			paseoStdio &&
			(paseoStdio.binding.scope.namespace !== input.policy.namespace ||
				paseoStdio.binding.capacity.resourceProfileRef !==
					input.policy.resourceProfileRef ||
				paseoStdio.binding.capacity.resourceConfigurationHash !==
					workloadResourceConfigurationHashV1(input.policy))
		)
			throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
		return {
			paseoStdioCandidate: paseoStdio?.binding,
			paseoStdioBindingSha256: paseoStdio?.bindingSha256,
			databaseUrl: input.databaseUrl,
			...(connectionConsumerRegistration !== undefined
				? {
						connectionConsumerRegistration,
					}
				: {}),
			workerId: input.workerId,
			containerBoundaryServiceToken: input.serviceToken,
			policy: structuredClone(input.policy),
			client,
			registry,
			decryptor,
			modelCatalog,
			modelAccess,
			probeRuntime,
			readStandardBrowserRelease: createStandardBrowserReleaseAdmission(
				"file:///var/run/agent-infra/deployment/",
				input.policy.namespace,
				Date.now,
				claudePaseoCandidate,
			),
			admissionPolicyRef: input.admissionPolicyRef,
			registrySubjectRef: input.registrySubjectRef,
			templateModelBindings,
			claudePaseoCandidate,
			singleAgentReadiness: input.singleAgentReadiness,
			singleAgentTemplateRelease: await readInstalledWorkerTemplateReleaseV1(
				input.singleAgentTemplateRelease,
				templateModelBindings,
				input.policy.namespace,
			),
			runtimeModelVersion: input.runtimeModelVersion,
			sdkSessionWriteApprovals: structuredClone(input.sdkSessionWriteApprovals),
			executionCapacityProfiles: structuredClone(
				input.executionCapacityProfiles,
			),
			...(input.files ? { files: input.files } : {}),
			...(input.evaluation ? { evaluation: input.evaluation } : {}),
			...(input.evaluationScoring
				? { evaluationScoring: input.evaluationScoring }
				: {}),
			...(input.skillMaterializer
				? { skillMaterializer: input.skillMaterializer }
				: {}),
			...(input.workspaceSnapshotResolver
				? { workspaceSnapshotResolver: input.workspaceSnapshotResolver }
				: {}),
			fetch: runtimeFetch,
			...(input.browserBinding ? { browserBinding: input.browserBinding } : {}),
			pollIntervalMs: input.pollIntervalMs,
			maximumAttempts: input.maximumAttempts,
			certificateReconciliationWrites: input.certificateReconciliationWrites,
			retainedPvcIdentityWrites: input.retainedPvcIdentityWrites === true,
			maximumApplyAttempts: input.maximumApplyAttempts,
			maximumObserveAttempts: input.maximumObserveAttempts,
			probeFailureThreshold: input.probeFailureThreshold,
			idleSandboxReclaimAfterMs: input.idleSandboxReclaimAfterMs,
			log: input.log,
		};
	} catch {
		throw new WorkloadDeploymentErrorV1(stage);
	}
}

type ReadinessFailurePhase =
	| "preflight"
	| "authorization"
	| "transport"
	| "http"
	| "response_read"
	| "response_format"
	| "response_schema"
	| "response_binding";

/** Readiness is an authenticated, bounded RuntimeHost protocol exchange. */
export function createWorkloadRuntimeProbeV1(options: {
	readonly namespace: string;
	readonly workerId: string;
	readonly authorization: WorkloadRuntimeProbeAuthorizationV1;
	readonly fetch?: typeof fetch;
	readonly log?: (message: string) => void;
}): PlatformWorkloadWorkerOptionsV1["probeRuntime"] {
	return async (input) => {
		const timeoutMs =
			input.sessionSandboxId || input.archiveSession
				? PI_BROWSER_SESSION_READINESS_TIMEOUT_MS
				: 10_000;
		const signal = AbortSignal.any([
			input.signal,
			AbortSignal.timeout(timeoutMs),
		]);
		const traceId = randomUUID();
		let phase: ReadinessFailurePhase = "preflight";
		let httpStatus: number | undefined;
		let abort = () => {};
		try {
			signal.throwIfAborted();
			return await Promise.race([
				new Promise<never>((_resolve, reject) => {
					abort = () => reject(new Error());
					signal.addEventListener("abort", abort, { once: true });
				}),
				(async () => {
					const archive = input.archiveSession;
					const sandboxId = archive?.sandboxId ?? input.sessionSandboxId;
					if (
						archive &&
						(input.sessionSandboxId !== undefined ||
							input.registeredSessionPodUid !== undefined ||
							input.browserBinding !== undefined ||
							!/^[\x21-\x7e]{1,8192}$/.test(archive.serviceToken))
					)
						throw new Error();
					const browser = archive
						? undefined
						: input.manifest.capabilities?.browser;
					if (
						sandboxId !== undefined &&
						(!/^[a-z0-9](?:[a-z0-9-]{0,53}[a-z0-9])?$/.test(sandboxId) ||
							(!archive && (!input.browserBinding || !browser)))
					)
						throw new Error();
					const service = sandboxId
						? `sandbox-${sandboxId}`
						: `${workloadResourceNameV1(input.agentId)}-probe`;
					const origin = `http://${service}.${options.namespace}.svc:${input.manifest.service.port}`;
					if (
						input.baseUrl !== origin ||
						!Number.isSafeInteger(input.workloadRevision) ||
						input.workloadRevision < 1
					)
						throw new Error();
					const common = {
						requestId: randomUUID(),
						traceId,
						workerId: options.workerId,
						agentId: input.agentId,
						workloadRevision: input.workloadRevision,
						fence: input.fence,
						imageDigest: input.imageDigest,
					};
					const request = archive
						? WorkloadReadinessRequestBindingV2Schema.parse({
								...common,
								schemaVersion: 2,
							})
						: WorkloadReadinessRequestBindingV1Schema.parse({
								...common,
								schemaVersion: 1,
								...(browser ? { browserDeclaration: browser } : {}),
								...(browser && input.browserRelease
									? { browserRelease: input.browserRelease }
									: {}),
								...(browser && input.browserBinding
									? { browserBinding: input.browserBinding }
									: {}),
							});
					if (
						browser &&
						(!input.browserBinding ||
							input.browserBinding.agentId !== input.agentId ||
							input.browserBinding.workloadRevision !==
								input.workloadRevision ||
							input.browserBinding.resourceFence !== input.fence ||
							input.browserBinding.imageDigest !== input.imageDigest)
					)
						throw new Error();
					const candidateDecision =
						request.schemaVersion === 1 &&
						request.browserRelease?.kind === "standard" &&
						request.browserRelease.candidateUserId
							? input.candidateReadinessDecision
							: undefined;
					phase = "authorization";
					candidateDecision?.assertCurrent();
					const authorization =
						request.schemaVersion === 2
							? await options.authorization.authorizeV2?.({ request }, signal)
							: await options.authorization.authorize({ request }, signal);
					signal.throwIfAborted();
					if (
						!authorization ||
						typeof authorization.serviceToken !== "string" ||
						!/^[\x21-\x7e]{1,8192}$/.test(authorization.serviceToken)
					)
						throw new Error();
					const bodySchema = archive
						? WorkloadReadinessRequestV2Schema
						: WorkloadReadinessRequestV1Schema;
					const body = bodySchema.parse({
						...request,
						grant: authorization.grant,
					});
					// Inspect scope before transport. Signature verification remains at RuntimeHost.
					if (body.grant.token.length > 16_384) throw new Error();
					const segments = body.grant.token.split(".");
					if (
						segments.length !== 3 ||
						segments.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))
					)
						throw new Error();
					const claimsSchema = archive
						? WorkloadReadinessGrantClaimsV2Schema
						: WorkloadReadinessGrantClaimsV1Schema;
					const claims = claimsSchema.parse(
						JSON.parse(
							Buffer.from(segments[1] ?? "", "base64url").toString("utf8"),
						),
					);
					if (
						archive?.minimumIssuedAt !== undefined &&
						(!Number.isSafeInteger(archive.minimumIssuedAt) ||
							claims.issuedAt < archive.minimumIssuedAt)
					)
						throw new Error();
					if (
						Object.entries(request).some(
							([field, value]) =>
								JSON.stringify(claims[field as keyof typeof claims]) !==
								JSON.stringify(value),
						)
					)
						throw new Error();
					let token = authorization.serviceToken;
					if (archive) token = archive.serviceToken;
					else if (sandboxId) {
						token = sessionSandboxServiceTokenV1(
							token,
							options.namespace,
							sandboxId,
						);
						if (input.registeredSessionPodUid)
							token = registeredSessionPodToken(
								token,
								input.registeredSessionPodUid,
							);
					}
					phase = "transport";
					const completeDecision = candidateDecision?.sent();
					const response = await (options.fetch ?? inClusterRuntimeFetch)(
						`${origin}${archive ? workloadReadinessV2Path : "/internal/runtime/v1/readiness"}`,
						{
							method: "POST",
							redirect: "error",
							signal,
							headers: {
								authorization: `Bearer ${token}`,
								"content-type": "application/json",
								"x-trace-id": request.traceId,
							},
							body: JSON.stringify(body),
						},
					);
					const status = response.status;
					if (status === 401 || status === 403) completeDecision?.();
					if (Number.isInteger(status) && status >= 100 && status <= 599)
						httpStatus = status;
					if (httpStatus !== undefined)
						phase = response.ok ? "response_read" : "http";
					const reader = response.body?.getReader();
					const cancelRead = () => {
						void reader?.cancel().catch(() => undefined);
					};
					signal.addEventListener("abort", cancelRead, { once: true });
					try {
						signal.throwIfAborted();
						// 5xx 是暂时性故障（#2252）；其余异常应答仍是探测失败（#2046）。
						if (isTransientProbeStatusV1(status))
							throw new WorkloadProbeIncompleteErrorV1(
								"readiness",
								"unavailable",
							);
						if (
							!response.ok ||
							(archive && status !== 200) ||
							!reader ||
							Number(response.headers.get("content-length")) > 65_536
						)
							throw new Error();
						const chunks: Uint8Array[] = [];
						let bytes = 0;
						while (true) {
							const next = await reader.read();
							signal.throwIfAborted();
							if (next.value) {
								bytes += next.value.byteLength;
								if (bytes > 65_536) throw new Error();
								chunks.push(next.value);
							}
							if (next.done) break;
						}
						phase = "response_format";
						const value = JSON.parse(
							new TextDecoder("utf8", { fatal: true }).decode(
								Buffer.concat(chunks, bytes),
							),
						);
						phase = "response_schema";
						const result = archive
							? WorkloadReadinessResponseV2Schema.parse(value)
							: WorkloadReadinessResponseV1Schema.parse(value);
						phase = "response_binding";
						if (
							Object.entries(request).some(
								([field, value]) =>
									JSON.stringify(result[field as keyof typeof result]) !==
									JSON.stringify(value),
							)
						)
							throw new Error();
						if (
							result.schemaVersion === 2 &&
							(result.grantId !== claims.grantId ||
								Date.now() >= claims.expiresAt)
						)
							throw new Error();
						completeDecision?.();
						return {
							core: "passed" as const,
							capabilities:
								result.schemaVersion === 1 ? result.capabilities : undefined,
						};
					} finally {
						signal.removeEventListener("abort", cancelRead);
						cancelRead();
					}
				})(),
			]);
		} catch (error) {
			// An expired bound or a transport that never answered is incomplete;
			// any answer that fails validation stays a probe failure (#2046).
			const reason = signal.aborted
				? "timeout"
				: workloadProbeIncompleteReasonV1(error);
			try {
				options.log?.(
					JSON.stringify({
						service: "platform-worker",
						code: "WORKLOAD_READINESS_PROBE_FAILED",
						agentId: input.agentId,
						workloadRevision: input.workloadRevision,
						traceId,
						phase,
						reason: reason ?? "response",
						httpStatus,
					}),
				);
			} catch {
				// Diagnostics are observational and must not change probe results.
			}
			throw new WorkloadDeploymentErrorV1(
				"WORKER_RUNTIME_PROBE_FAILED",
				reason
					? { cause: new WorkloadProbeIncompleteErrorV1("readiness", reason) }
					: undefined,
			);
		} finally {
			signal.removeEventListener("abort", abort);
		}
	};
}

/** The actual Ed25519 signer lives only in the Worker deployment process. */
export function createWorkloadReadinessAuthorizationV1(options: {
	readonly workerId: string;
	readonly issuer: string;
	readonly keyId: string;
	readonly privateKey: string | KeyObject;
	readonly serviceToken: string;
	readonly now?: () => number;
}): WorkloadRuntimeProbeAuthorizationV1 {
	let key: KeyObject;
	try {
		key =
			typeof options.privateKey === "string"
				? createPrivateKey(options.privateKey)
				: options.privateKey;
		if (
			key.type !== "private" ||
			key.asymmetricKeyType !== "ed25519" ||
			!options.keyId ||
			!options.issuer ||
			!/^[\x21-\x7e]{1,8192}$/.test(options.serviceToken)
		)
			throw new Error();
	} catch {
		throw new WorkloadDeploymentErrorV1("WORKER_CONFIGURATION_INVALID");
	}
	const { workerId, issuer, keyId, serviceToken } = options;
	function signReadiness(
		value: ProbeRequest | ProbeRequestV2,
		signal: AbortSignal,
	) {
		try {
			signal.throwIfAborted();
			const request =
				value.schemaVersion === 2
					? WorkloadReadinessRequestBindingV2Schema.parse(value)
					: WorkloadReadinessRequestBindingV1Schema.parse(value);
			if (request.workerId !== workerId) throw new Error();
			const now = (options.now ?? Date.now)();
			const claimsSchema =
				request.schemaVersion === 2
					? WorkloadReadinessGrantClaimsV2Schema
					: WorkloadReadinessGrantClaimsV1Schema;
			const claims = claimsSchema.parse({
				...request,
				issuer,
				audience:
					request.schemaVersion === 2
						? "runtime_host_readiness_v2"
						: "runtime_host_readiness",
				purpose: "readiness.read",
				grantId: randomUUID(),
				issuedAt: now,
				expiresAt: now + 30_000,
			});
			const header = Buffer.from(
				JSON.stringify({
					alg: "EdDSA",
					kid: keyId,
					typ: "workload-readiness+jws",
				}),
			).toString("base64url");
			const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
			const unsigned = `${header}.${payload}`;
			const signature = sign(
				null,
				Buffer.from(unsigned, "ascii"),
				key,
			).toString("base64url");
			return `${unsigned}.${signature}`;
		} catch {
			throw new WorkloadDeploymentErrorV1("WORKER_RUNTIME_PROBE_FAILED");
		}
	}
	return {
		async authorize({ request }, signal) {
			return {
				serviceToken,
				grant: {
					schemaVersion: 1,
					format: "workload-readiness-jws",
					token: signReadiness(request, signal),
				},
			};
		},
		async authorizeV2({ request }, signal) {
			return {
				serviceToken,
				grant: {
					schemaVersion: 2,
					format: "workload-readiness-jws",
					token: signReadiness(request, signal),
				},
			};
		},
	};
}
