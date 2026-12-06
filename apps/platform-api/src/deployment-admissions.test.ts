import { createHash } from "node:crypto";
import { MultiServiceResourceProfileAnnotationV1 } from "@agent-infra/contracts/pilot";
import {
	adoptTemplateValidationV2,
	standardTemplateReadinessV1,
	templateValidationPayloadHashV1,
} from "@agent-infra/model-catalog";
import type { OperationalEvent } from "@agent-infra/observability";
import { createHttpObservability } from "@agent-infra/observability/http";
import {
	type AgentConfigurationModelInputV1,
	type AgentConfigurationModelV1,
	type AgentConfigurationSourceV1,
	createAgentConfigurationUseCaseV1,
} from "@agent-infra/platform-core";
import { FakeAgentConfigurationTransactionV1 } from "@agent-infra/platform-core/testing";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { stringify as stringifyYaml } from "yaml";
import { administratorAdmissionReference } from "../../../deploy/ack/production-publication-admin-read.ts";
import {
	createDeploymentAdmissionsV1,
	createDeploymentConfigurationProjectionV2,
	type DeploymentAdmissionInputV1,
	readTemplateReadiness,
} from "./deployment-admissions.js";
import { deploymentDiagnosticV1 } from "./deployment-diagnostic.js";
import { createDeploymentIdentityScope } from "./deployment-identity.js";
import type { IdentityContext } from "./http/identity.js";

const actor: IdentityContext = {
	schemaVersion: 1,
	userId: "alice",
	displayName: "Alice",
	accountStatus: "active",
	organizationIds: ["org-a"],
	roles: ["employee"],
	authorizationRevision: "identity-a",
};
const request = {
	schemaVersion: 1,
	agentId: "agent-a",
	requestId: "request-a",
	traceId: "trace-a",
} as const;
const manifestMediaType = "application/vnd.oci.image.manifest.v1+json";
const configMediaType = "application/vnd.oci.image.config.v1+json";
const digest = (text: string) =>
	`sha256:${createHash("sha256").update(text).digest("hex")}`;

/** Synthetic registry bytes exercise the actual OCI parser, digest and policy path. */
function fixture(
	mode: "platform-adapter" | "self-managed" = "platform-adapter",
	connection = false,
) {
	const runtime = {
		schemaVersion: 1,
		interactionMode: mode,
		...(mode === "platform-adapter" ? { protocol: "acp" } : {}),
		service: { port: 8080 },
		health: { path: "/healthz" },
		capabilities: { modelSelection: true, connection },
	};
	const config = JSON.stringify({
		os: "linux",
		architecture: "amd64",
		config: {
			Entrypoint: ["node"],
			Cmd: ["host.mjs"],
			WorkingDir: "/workspace",
			User: "10001",
			Env: [],
			Labels: { "io.agora.agent.runtime.manifest": JSON.stringify(runtime) },
		},
	});
	const configDigest = digest(config);
	const manifest = JSON.stringify({
		schemaVersion: 2,
		mediaType: manifestMediaType,
		config: {
			mediaType: configMediaType,
			digest: configDigest,
			size: Buffer.byteLength(config),
		},
		layers: [],
	});
	const imageDigest = digest(manifest);
	const modelBinding = {
		templateId: "codex",
		imageDigest,
		driver: "codex" as const,
		protocol: "openai-responses-v1" as const,
	};
	const validation = {
		schemaVersion: 1 as const,
		templateId: "codex",
		imageDigest,
		driver: "codex" as const,
		configurationRevision: "config-a",
		status: "passed" as const,
		evidenceKind: "real-runtime-model" as const,
		executionId: "execution-a",
		modelId: "model-a",
		validatedAt: Date.now() - 1_000,
		validUntil: Date.now() + 60_000,
	};
	const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
		const url = new URL(
			input instanceof Request ? input.url : input.toString(),
		);
		if (
			decodeURIComponent(url.pathname) ===
				`/v2/codex/manifests/${imageDigest}` ||
			decodeURIComponent(url.pathname) === `/v2/agents/manifests/${imageDigest}`
		)
			return new Response(manifest, {
				headers: {
					"content-type": manifestMediaType,
					"docker-content-digest": imageDigest,
				},
			});
		if (
			decodeURIComponent(url.pathname) === `/v2/codex/blobs/${configDigest}` ||
			decodeURIComponent(url.pathname) === `/v2/agents/blobs/${configDigest}`
		)
			return new Response(config, {
				headers: { "content-type": configMediaType },
			});
		return new Response(null, { status: 404 });
	});
	const authorize = vi.fn<
		DeploymentAdmissionInputV1["registry"]["policy"]["authorize"]
	>(async () => ({
		status: "admitted",
		decisionRef: "decision-a",
		evaluatedAt: "2026-09-14T00:00:00Z",
	}));
	const catalog = {
		schemaVersion: 1,
		revision: "catalog-a",
		validUntil: Date.now() + 60_000,
		endpoints: [
			{
				endpointId: "endpoint-a",
				baseUrl: "https://models.example.test/v1",
				origin: "https://models.example.test",
				protocol: "openai-responses-v1",
				security: { tls: "verify-peer", redirects: "reject" },
				capabilities: {
					streaming: true,
					tools: true,
					reasoningLevels: ["medium", "high"],
				},
				allowedModels: ["model-a", "model-b"],
				available: true,
			},
		],
	};
	const load = vi.fn(async (_signal: AbortSignal): Promise<unknown> => catalog);
	const input: DeploymentAdmissionInputV1 = {
		currentIdentity: vi.fn(async () => actor),
		registry: {
			endpoint: "https://registry.example.test",
			imageReferencePrefix: "registry.example.test/agents",
			admissionPolicyRef: "policy-a",
			fetch,
			policy: { authorize },
		},
		templates: [
			{
				templateId: "codex",
				imageDigest,
				imageReference: `registry.example.test/agents/codex@${imageDigest}`,
				allowedEnvironmentKeys: ["LANG"],
				allowedSecretKeys: ["MODEL_API_KEY"],
				platformManagedKeys: ["PORT"],
				connectionEnabled: false,
				modelBinding,
				codexModelProfiles: [
					{ model: "model-a", reasoningLevels: ["medium", "high"] },
					{ model: "model-b", reasoningLevels: ["medium", "high"] },
				],
				configurationRevision: "config-a",
				loadValidation: async () => validation,
			},
		],
		modelCatalog: { revision: "catalog-a", load },
		channelPolicy: {
			revision: "channels-a",
			bindings: [
				{
					kind: "wecom_bot",
					bindingReference: "bot-a",
					agentId: "agent-a",
					actorIds: ["alice"],
				},
			],
		},
	};
	const readiness = standardTemplateReadinessV1({
		templateId: "codex",
		imageDigest,
		binding: modelBinding,
		configurationRevision: "config-a",
		validation,
		now: Date.now(),
	});
	if (readiness.state !== "ready") throw new Error("fixture readiness failed");
	const templateRevision = `template-${createHash("sha256")
		.update(
			JSON.stringify({
				registration: {
					templateId: "codex",
					imageDigest,
					modelBinding,
					configurationRevision: "config-a",
				},
				validation: readiness.revision,
			}),
		)
		.digest("hex")}`;
	return {
		input,
		authorize,
		fetch,
		imageDigest,
		catalog,
		load,
		templateRevision,
	};
}

it("derives administrator preparation from the actual SDK admission instead of the legacy five-field binding", async () => {
	const original = fixture().input.templates[0];
	if (!original?.loadValidation || !original.modelBinding)
		throw new Error("Missing validation fixture");
	const now = Date.now();
	const validationContext = {
		sourceCommit: "a".repeat(40),
		clusterUid: "cluster-a",
		namespace: "ack-test",
		namespaceUid: "namespace-a",
		installationId: "installation-a",
	};
	const validation = adoptTemplateValidationV2({
		candidate: {
			...((await original.loadValidation(AbortSignal.timeout(1000))) as object),
			sourceCommit: validationContext.sourceCommit,
		},
		context: validationContext,
		adoptedAt: now,
		candidateFileSha256: "b".repeat(64),
		preflightFileSha256: "c".repeat(64),
	});
	const fiveFields = {
		...original.modelBinding,
		imageRepository: "registry.example.test/codex",
	};
	const projected = { ...fiveFields, transport: "paseo-sdk-pod" as const };
	const reuse = {
		...original,
		validationContext,
		loadValidation: async () => validation,
	};
	const actual = await readTemplateReadiness({
		...reuse,
		modelBinding: projected,
	});
	const legacy = await readTemplateReadiness({
		...reuse,
		modelBinding: fiveFields,
	});
	expect(actual.state).toBe("ready");
	expect(legacy.state).toBe("ready");
	expect(actual.revision).not.toBe(legacy.revision);
	const evidence = {
		templateId: original.templateId,
		imageDigest: original.imageDigest,
		configurationRevision: original.configurationRevision,
		validation,
		validationContext,
		now,
	};
	expect(
		administratorAdmissionReference(
			{ ...evidence, binding: projected },
			standardTemplateReadinessV1,
		),
	).toBe(actual.revision);
	expect(
		administratorAdmissionReference(
			{ ...evidence, binding: fiveFields },
			standardTemplateReadinessV1,
		),
	).toBe(legacy.revision);
});

function modelInput(replaceCredential = true): AgentConfigurationModelInputV1 {
	return {
		options: [
			{
				optionId: "option-a",
				endpointId: "endpoint-a",
				modelId: "model-a",
				reasoningLevels: ["medium", "high"],
				replaceCredential,
			},
		],
		defaultOptionId: "option-a",
		defaultReasoningLevel: "medium",
	};
}

/**
 * 两个服务（web 入口 + worker）加一个迁移 Job 的 digest-only 清单。`annotations` 按资源名
 * 合并到对应资源的 metadata，用于在 Service 或工作负载上声明档位。
 */
function twoServiceManifest(
	image: string,
	annotations: Readonly<Record<string, Record<string, string>>> = {},
) {
	const withAnnotations = <
		T extends { metadata: { name: string; annotations?: object } },
	>(
		resource: T,
		key = resource.metadata.name,
	) =>
		annotations[key]
			? {
					...resource,
					metadata: {
						...resource.metadata,
						annotations: {
							...resource.metadata.annotations,
							...annotations[key],
						},
					},
				}
			: resource;
	return JSON.stringify({
		schemaVersion: 1,
		entryServiceName: "web",
		resources: [
			withAnnotations({
				apiVersion: "apps/v1",
				kind: "Deployment",
				metadata: { name: "web" },
				spec: {
					replicas: 1,
					selector: { matchLabels: { app: "web" } },
					template: {
						metadata: { labels: { app: "web" } },
						spec: {
							volumes: [{ name: "config", configMap: { name: "web-config" } }],
							containers: [
								{
									name: "web",
									image,
									ports: [{ name: "http", port: 8080, targetPort: 8080 }],
									volumeMounts: [
										{ name: "config", mountPath: "/etc/web", readOnly: true },
									],
								},
							],
						},
					},
				},
			}),
			withAnnotations({
				apiVersion: "apps/v1",
				kind: "Deployment",
				metadata: { name: "worker" },
				spec: {
					replicas: 1,
					selector: { matchLabels: { app: "worker" } },
					template: {
						metadata: { labels: { app: "worker" } },
						spec: {
							containers: [
								{
									name: "worker",
									image,
									ports: [{ name: "http", port: 8080, targetPort: 8080 }],
								},
							],
						},
					},
				},
			}),
			withAnnotations(
				{
					apiVersion: "v1",
					kind: "Service",
					metadata: {
						name: "web",
						annotations: { "agent-infra.agora.io/entry": "true" },
					},
					spec: {
						type: "ClusterIP",
						selector: { app: "web" },
						ports: [{ name: "http", port: 8080, targetPort: 8080 }],
					},
				},
				"service/web",
			),
			withAnnotations(
				{
					apiVersion: "v1",
					kind: "Service",
					metadata: { name: "worker" },
					spec: {
						type: "ClusterIP",
						selector: { app: "worker" },
						ports: [{ name: "http", port: 8080, targetPort: 8080 }],
					},
				},
				"service/worker",
			),
			{
				apiVersion: "v1",
				kind: "ConfigMap",
				metadata: { name: "web-config" },
				spec: { data: { "app.conf": "port=8080\n" } },
			},
			withAnnotations({
				apiVersion: "batch/v1",
				kind: "Job",
				metadata: { name: "migrate" },
				spec: {
					backoffLimit: 1,
					activeDeadlineSeconds: 300,
					template: {
						metadata: { labels: { app: "migration" } },
						spec: {
							restartPolicy: "Never",
							containers: [{ name: "migrate", image }],
						},
					},
				},
			}),
		],
	});
}

const smallMultiServiceProfile = {
	profileId: "small",
	displayName: "Small",
	estimatedResources: { cpuMillicores: 100, memoryMiB: 128, storageGiB: 1 },
	resources: {
		requests: { cpu: "25m", memory: "32Mi" },
		limits: { cpu: "100m", memory: "128Mi" },
	},
} as const;

function multiServiceRequest(manifest: string) {
	return {
		...request,
		requested: {
			kind: "custom" as const,
			interactionMode: "self-managed" as const,
			identityResponsibility: "self-managed" as const,
			manifest,
		},
	};
}

describe("production deployment admissions", () => {
	it("keeps the catalog and both server admission checks on the same adopted registration across the old TTL", async () => {
		let now = Date.now();
		const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
		try {
			const f = fixture();
			const registration = f.input.templates[0];
			if (!registration?.loadValidation)
				throw new Error("Expected validation fixture");
			const context = {
				sourceCommit: "a".repeat(40),
				clusterUid: "cluster-a",
				namespace: "ack-test",
				namespaceUid: "namespace-a",
				installationId: "installation-a",
			};
			const candidate = {
				...((await registration.loadValidation(
					AbortSignal.timeout(1000),
				)) as object),
				sourceCommit: context.sourceCommit,
			};
			const adopted = adoptTemplateValidationV2({
				candidate,
				context,
				adoptedAt: now,
				candidateFileSha256: "b".repeat(64),
				preflightFileSha256: "c".repeat(64),
			});
			let currentValidation: unknown = adopted;
			const input = {
				...f.input,
				templates: [
					{
						...registration,
						validationContext: context,
						loadValidation: async () => currentValidation,
					},
				],
			};
			const projection = createDeploymentConfigurationProjectionV2(input);
			const before = (await projection()).templates.find(
				(t) => t.templateId === "codex",
			)?.readiness;
			expect(before?.state).toBe("ready");
			if (!before?.revision) throw new Error("Expected ready fixture");
			const templateRevision = before.revision;
			now += 3_600_001;
			f.catalog.validUntil = now + 60_000;
			const after = (await projection()).templates.find(
				(t) => t.templateId === "codex",
			)?.readiness;
			expect(after).toEqual(before);
			const admissions = createDeploymentAdmissionsV1(input);
			const apply = () =>
				admissions.imageAdmission.admitImage({
					...request,
					requested: {
						kind: "standard",
						templateId: "codex",
						templateRevision,
					},
				});
			expect((await apply()).status).toBe("admitted");
			f.authorize.mockImplementationOnce(async () => {
				const disabled = {
					...adopted,
					candidate: { ...adopted.candidate, status: "disabled" as const },
					adoption: { ...adopted.adoption },
				};
				disabled.adoption.candidatePayloadSha256 =
					templateValidationPayloadHashV1(disabled.candidate);
				currentValidation = disabled;
				return {
					status: "admitted",
					decisionRef: "decision-after-revocation",
					evaluatedAt: "2026-09-14T00:00:00Z",
				};
			});
			expect((await apply()).status).toBe("rejected");
			expect(
				(await projection()).templates.find((t) => t.templateId === "codex")
					?.readiness?.state,
			).toBe("disabled");
			currentValidation = {
				...adopted,
				adoption: {
					...adopted.adoption,
					target: { ...context, namespaceUid: "other-target" },
				},
			};
			expect((await apply()).status).toBe("rejected");
		} finally {
			clock.mockRestore();
		}
	});
	it.each([
		"source",
		"image",
		"driver",
		"configuration",
		"target",
		"failed",
		"disabled",
		"revoked",
		"throws",
		"timeout",
	] as const)(
		"rejects %s after an adopted consumer was ready (#4070 AC-16)",
		async (failure) => {
			const f = fixture();
			const registration = f.input.templates[0];
			if (!registration?.loadValidation)
				throw new Error("Missing validation fixture");
			const context = {
				sourceCommit: "a".repeat(40),
				clusterUid: "cluster-a",
				namespace: "ack-test",
				namespaceUid: "namespace-a",
				installationId: "installation-a",
			};
			const candidate = {
				...((await registration.loadValidation(
					AbortSignal.timeout(1000),
				)) as object),
				sourceCommit: context.sourceCommit,
			};
			const adopted = adoptTemplateValidationV2({
				candidate,
				context,
				adoptedAt: Date.now(),
				candidateFileSha256: "b".repeat(64),
				preflightFileSha256: "c".repeat(64),
			});
			let broken = false;
			const loadValidation = async (signal: AbortSignal): Promise<unknown> => {
				if (!broken) return adopted;
				if (failure === "throws")
					throw new Error("validation storage unavailable");
				if (failure === "timeout")
					return new Promise(() => {
						// The loader intentionally ignores cancellation; the production operation must bound it.
						void signal;
					});
				// The publisher's existing revocation contract removes the adopted report.
				if (failure === "revoked") return {};
				const changed = structuredClone(adopted);
				if (failure === "source")
					changed.candidate.sourceCommit = "d".repeat(40);
				if (failure === "image")
					changed.candidate.imageDigest = `sha256:${"d".repeat(64)}`;
				if (failure === "driver") changed.candidate.driver = "claude";
				if (failure === "configuration")
					changed.candidate.configurationRevision = "changed";
				if (failure === "target")
					changed.adoption.target.namespaceUid = "changed";
				if (failure === "failed" || failure === "disabled")
					changed.candidate.status = failure;
				// Preserve a valid payload hash so mismatches exercise binding/status guards.
				changed.adoption.candidatePayloadSha256 =
					templateValidationPayloadHashV1(changed.candidate);
				return changed;
			};
			const input = {
				...f.input,
				templates: [
					{ ...registration, validationContext: context, loadValidation },
				],
			};
			const project = createDeploymentConfigurationProjectionV2(input);
			const admissions = createDeploymentAdmissionsV1(input);
			const readiness = (await project()).templates.find(
				(t) => t.templateId === "codex",
			)?.readiness;
			expect(readiness?.state).toBe("ready");
			if (!readiness?.revision) throw new Error("Missing ready revision");
			const templateRevision = readiness.revision;
			const apply = () =>
				admissions.imageAdmission.admitImage({
					...request,
					requested: {
						kind: "standard",
						templateId: "codex",
						templateRevision,
					},
				});
			expect((await apply()).status).toBe("admitted");
			broken = true;
			// Shorten only the timer duration; exercise real asynchronous cancellation.
			const realTimeout = AbortSignal.timeout.bind(AbortSignal);
			const timeout = vi.spyOn(AbortSignal, "timeout");
			if (failure === "timeout")
				timeout.mockImplementation(() => realTimeout(10));
			try {
				expect(
					(await project()).templates.find((t) => t.templateId === "codex")
						?.readiness,
				).toMatchObject({
					state:
						failure === "throws" || failure === "timeout"
							? "unavailable"
							: failure === "failed" || failure === "disabled"
								? failure
								: failure === "revoked" ||
										failure === "source" ||
										failure === "target"
									? "unverified"
									: "stale",
					revision: null,
				});
				if (failure === "throws" || failure === "timeout")
					await expect(apply()).rejects.toThrow(
						"PLATFORM_DEPLOYMENT_TEMPLATE_VALIDATION_UNAVAILABLE",
					);
				else expect((await apply()).status).toBe("rejected");
				if (failure === "timeout") expect(timeout).toHaveBeenCalledWith(10_000);
			} finally {
				timeout.mockRestore();
			}
		},
	);
	it("keeps ModelCatalog expiry independent of adopted template readiness (#4070 AC-16)", async () => {
		const f = fixture();
		const registration = f.input.templates[0];
		if (!registration?.loadValidation)
			throw new Error("Missing validation fixture");
		const context = {
			sourceCommit: "a".repeat(40),
			clusterUid: "cluster-a",
			namespace: "ack-test",
			namespaceUid: "namespace-a",
			installationId: "installation-a",
		};
		const adopted = adoptTemplateValidationV2({
			candidate: {
				...((await registration.loadValidation(
					AbortSignal.timeout(1000),
				)) as object),
				sourceCommit: context.sourceCommit,
			},
			context,
			adoptedAt: Date.now(),
			candidateFileSha256: "b".repeat(64),
			preflightFileSha256: "c".repeat(64),
		});
		const input = {
			...f.input,
			templates: [
				{
					...registration,
					validationContext: context,
					loadValidation: async () => adopted,
				},
			],
		};
		const admissions = createDeploymentAdmissionsV1(input);
		expect(
			(
				await admissions.modelAdmission.admitModels({
					...request,
					current: null,
					requested: modelInput(),
				})
			).status,
		).toBe("admitted");
		f.catalog.validUntil = Date.now() - 1;
		expect(
			(await createDeploymentConfigurationProjectionV2(input)()).templates.find(
				(t) => t.templateId === "codex",
			)?.readiness?.state,
		).toBe("ready");
		expect(
			(
				await admissions.modelAdmission.admitModels({
					...request,
					current: null,
					requested: modelInput(),
				})
			).status,
		).toBe("rejected");
	});

	it("rejects a manifest over the resource cap with its reason before any registry call", async () => {
		const f = fixture("self-managed");
		// 默认档位每个工作负载 100m；web + worker 恰为 200m，迁移 Job 使总量超限。
		const admissions = createDeploymentAdmissionsV1({
			...f.input,
			imageRepository: "registry.example.test/agents/codex",
			multiServiceResourceCap: {
				cpuMillicores: 250,
				memoryMiB: 4_096,
				storageGiB: 20,
			},
		});
		const result = await admissions.imageAdmission.admitImage(
			multiServiceRequest(twoServiceManifest(f.imageDigest)),
		);
		expect(result).toEqual({
			schemaVersion: 1,
			agentId: request.agentId,
			requestId: request.requestId,
			status: "rejected",
			reason: "multi_service_resource_cap_exceeded",
		});
		expect(f.fetch).not.toHaveBeenCalled();
		expect(f.authorize).not.toHaveBeenCalled();
	});

	it("rejects an unknown resource profile without a cap reason or registry call", async () => {
		const f = fixture("self-managed");
		const admissions = createDeploymentAdmissionsV1({
			...f.input,
			imageRepository: "registry.example.test/agents/codex",
			multiServiceResourceProfiles: [smallMultiServiceProfile],
		});
		const result = await admissions.imageAdmission.admitImage(
			multiServiceRequest(
				twoServiceManifest(f.imageDigest, {
					"service/worker": {
						[MultiServiceResourceProfileAnnotationV1]: "missing",
					},
				}),
			),
		);
		expect(result).toEqual({
			schemaVersion: 1,
			agentId: request.agentId,
			requestId: request.requestId,
			status: "rejected",
		});
		expect(f.fetch).not.toHaveBeenCalled();
		expect(f.authorize).not.toHaveBeenCalled();
	});

	it("admits Service and workload profiles configured by the deployment", async () => {
		const f = fixture("self-managed");
		const admissions = createDeploymentAdmissionsV1({
			...f.input,
			imageRepository: "registry.example.test/agents/codex",
			multiServiceResourceProfiles: [smallMultiServiceProfile],
		});
		const result = await admissions.imageAdmission.admitImage(
			multiServiceRequest(
				twoServiceManifest(f.imageDigest, {
					"service/web": { [MultiServiceResourceProfileAnnotationV1]: "small" },
					migrate: { [MultiServiceResourceProfileAnnotationV1]: "small" },
				}),
			),
		);
		expect(result).toMatchObject({
			status: "admitted",
			source: { kind: "custom", interactionMode: "self-managed" },
		});
		expect(f.fetch).toHaveBeenCalled();
	});

	it("admits a two-service digest-only manifest before Worker side effects", async () => {
		const f = fixture("self-managed");
		const admissions = createDeploymentAdmissionsV1({
			...f.input,
			imageRepository: "registry.example.test/agents/codex",
		});
		const manifest = twoServiceManifest(f.imageDigest);
		const result = await admissions.imageAdmission.admitImage(
			multiServiceRequest(manifest),
		);
		expect(result).toMatchObject({
			status: "admitted",
			source: { kind: "custom", interactionMode: "self-managed" },
		});
		if (
			result.status === "admitted" &&
			result.source.kind === "custom" &&
			"manifest" in result.source
		) {
			expect(JSON.parse(result.source.manifest)).toEqual(JSON.parse(manifest));
			expect(result.manifestBinding).toEqual({
				requestedSha256: digest(manifest).slice("sha256:".length),
				canonicalSha256: digest(result.source.manifest).slice("sha256:".length),
			});
		}
		expect(f.fetch).toHaveBeenCalled();
	});

	it.each([
		"newline",
		"pretty-json",
		"yaml",
		"replaced-request",
		"replaced-canonical",
		"missing-binding",
	] as const)(
		"executes the production manifest admission through Core: %s",
		async (scenario) => {
			const f = fixture("self-managed");
			const admissions = createDeploymentAdmissionsV1({
				...f.input,
				imageRepository: "registry.example.test/agents/codex",
			});
			const original = twoServiceManifest(f.imageDigest);
			const initial = await admissions.imageAdmission.admitImage(
				multiServiceRequest(original),
			);
			if (initial.status !== "admitted" || !("manifest" in initial.source))
				throw new Error("Expected production manifest admission");
			const document = JSON.parse(initial.source.manifest);
			document.resources.find(
				(resource: { kind: string }) => resource.kind === "ConfigMap",
			).spec.data["app.conf"] = "port=8080\nmode=updated\n";
			const canonical = JSON.stringify(document);
			const manifest =
				scenario === "yaml"
					? stringifyYaml(document)
					: scenario === "pretty-json"
						? `${JSON.stringify(document, null, 2)}\n`
						: `${canonical}\n`;
			const transaction = new FakeAgentConfigurationTransactionV1({
				schemaVersion: 2,
				agentId: request.agentId,
				revision: 1,
				source: initial.source,
				modelConfiguration: null,
				environment: [],
				secrets: [],
				channels: [],
				channelRevision: "channels-a",
			});
			const admitImage = vi.fn<typeof admissions.imageAdmission.admitImage>(
				async (input) => {
					const result = await admissions.imageAdmission.admitImage(
						scenario === "replaced-request"
							? { ...input, requested: multiServiceRequest(original).requested }
							: input,
					);
					if (result.status !== "admitted") return result;
					if (scenario === "replaced-canonical")
						return { ...result, source: initial.source };
					if (scenario === "missing-binding") {
						const { manifestBinding: _binding, ...unbound } = result;
						return unbound;
					}
					return result;
				},
			);
			const core = createAgentConfigurationUseCaseV1({
				...admissions,
				transaction,
				imageAdmission: { admitImage },
				authorizationAdmission: {
					async authorize(input) {
						return {
							schemaVersion: 1,
							status: "admitted",
							agentId: input.agentId,
							actorId: input.actorId,
							authorizationRevision: "authorization_9",
						};
					},
				},
			});
			const upgraded = core.upgradeCustomManifest(
				{
					...request,
					manifest,
					idempotencyKey: `manifest-${scenario}`,
				},
				{
					schemaVersion: 1,
					actorId: actor.userId,
					rawRequestDigest: digest(manifest).slice("sha256:".length),
				},
			);
			if (scenario.startsWith("replaced-") || scenario === "missing-binding") {
				await expect(upgraded).rejects.toMatchObject({ code: "not_admitted" });
				expect(transaction.snapshot()).toMatchObject({
					configuration: { revision: 1, source: initial.source },
					commitCount: 0,
					outboxCount: 0,
					auditCount: 0,
				});
			} else {
				await expect(upgraded).resolves.toMatchObject({
					revision: 2,
					changedFields: ["source"],
				});
				expect(transaction.snapshot()).toMatchObject({
					configuration: {
						revision: 2,
						source: { manifest: canonical, imageDigest: digest(canonical) },
					},
					commitCount: 1,
					outboxCount: 1,
					auditCount: 1,
				});
			}
			expect(admitImage).toHaveBeenCalledOnce();
		},
	);

	it("admits one StatefulSet service with a PVC in the multi-service contract", async () => {
		const f = fixture("self-managed");
		const admissions = createDeploymentAdmissionsV1({
			...f.input,
			imageRepository: "registry.example.test/agents/codex",
		});
		const document = JSON.parse(
			JSON.stringify({
				schemaVersion: 1,
				entryServiceName: "web",
				resources: [
					{
						apiVersion: "apps/v1",
						kind: "Deployment",
						metadata: { name: "web" },
						spec: {
							replicas: 1,
							selector: { matchLabels: { app: "web" } },
							template: {
								metadata: { labels: { app: "web" } },
								spec: {
									containers: [
										{
											name: "web",
											image: f.imageDigest,
											ports: [{ name: "http", port: 8080, targetPort: 8080 }],
										},
									],
								},
							},
						},
					},
					{
						apiVersion: "apps/v1",
						kind: "StatefulSet",
						metadata: { name: "db" },
						spec: {
							replicas: 1,
							serviceName: "db",
							selector: { matchLabels: { app: "db" } },
							template: {
								metadata: { labels: { app: "db" } },
								spec: {
									containers: [
										{
											name: "db",
											image: f.imageDigest,
											ports: [{ name: "db", port: 8080, targetPort: 8080 }],
										},
									],
								},
							},
						},
					},
					{
						apiVersion: "v1",
						kind: "Service",
						metadata: {
							name: "web",
							annotations: { "agent-infra.agora.io/entry": "true" },
						},
						spec: {
							type: "ClusterIP",
							selector: { app: "web" },
							ports: [{ name: "http", port: 8080, targetPort: 8080 }],
						},
					},
					{
						apiVersion: "v1",
						kind: "Service",
						metadata: { name: "db" },
						spec: {
							type: "ClusterIP",
							selector: { app: "db" },
							ports: [{ name: "db", port: 8080, targetPort: 8080 }],
						},
					},
					{
						apiVersion: "v1",
						kind: "PersistentVolumeClaim",
						metadata: { name: "db-data" },
						spec: {
							accessModes: ["ReadWriteOnce"],
							resources: { requests: { storage: "100Gi" } },
						},
					},
				],
			}),
		);
		const result = await admissions.imageAdmission.admitImage({
			...request,
			requested: {
				kind: "custom",
				interactionMode: "self-managed",
				identityResponsibility: "self-managed",
				manifest: JSON.stringify(document),
			},
		});
		expect(result).toMatchObject({ status: "admitted" });
	});

	it("admits four workloads with one Service and PVC per StatefulSet", async () => {
		const f = fixture("self-managed");
		const admissions = createDeploymentAdmissionsV1({
			...f.input,
			imageRepository: "registry.example.test/agents/codex",
		});
		const image = f.imageDigest;
		const workload = (name: string, kind: "Deployment" | "StatefulSet") => ({
			apiVersion: "apps/v1",
			kind,
			metadata: { name },
			spec: {
				replicas: 1,
				...(kind === "StatefulSet" ? { serviceName: name } : {}),
				selector: { matchLabels: { app: name } },
				template: {
					metadata: { labels: { app: name } },
					spec: {
						containers: [
							{
								name,
								image,
								ports: [{ name: "http", port: 8080, targetPort: 8080 }],
							},
						],
					},
				},
			},
		});
		const service = (name: string, entry = false) => ({
			apiVersion: "v1",
			kind: "Service" as const,
			metadata: {
				name,
				...(entry
					? { annotations: { "agent-infra.agora.io/entry": "true" } }
					: {}),
			},
			spec: {
				type: "ClusterIP" as const,
				selector: { app: name },
				ports: [{ name: "http", port: 8080, targetPort: 8080 }],
			},
		});
		const pvc = (name: string) => ({
			apiVersion: "v1" as const,
			kind: "PersistentVolumeClaim" as const,
			metadata: { name: `${name}-data` },
			spec: {
				accessModes: ["ReadWriteOnce" as const],
				resources: { requests: { storage: "1Gi" } },
			},
		});
		const resources = [
			workload("web", "Deployment"),
			workload("api", "Deployment"),
			workload("postgres", "StatefulSet"),
			workload("redis", "StatefulSet"),
			service("web", true),
			service("api"),
			service("postgres"),
			service("redis"),
			pvc("postgres"),
			pvc("redis"),
		];
		const result = await admissions.imageAdmission.admitImage({
			...request,
			requested: {
				kind: "custom",
				interactionMode: "self-managed",
				identityResponsibility: "self-managed",
				manifest: JSON.stringify({
					schemaVersion: 1,
					entryServiceName: "web",
					resources,
				}),
			},
		});
		expect(result).toMatchObject({ status: "admitted" });
	});

	it("rejects a StatefulSet without its corresponding PVC before registry admission", async () => {
		const f = fixture("self-managed");
		const admissions = createDeploymentAdmissionsV1({
			...f.input,
			imageRepository: "registry.example.test/agents/codex",
		});
		const result = await admissions.imageAdmission.admitImage({
			...request,
			requested: {
				kind: "custom",
				interactionMode: "self-managed",
				identityResponsibility: "self-managed",
				manifest: JSON.stringify({
					schemaVersion: 1,
					entryServiceName: "web",
					resources: [
						{
							apiVersion: "apps/v1",
							kind: "StatefulSet",
							metadata: { name: "web" },
							spec: {
								replicas: 1,
								serviceName: "web",
								selector: { matchLabels: { app: "web" } },
								template: {
									metadata: { labels: { app: "web" } },
									spec: {
										containers: [
											{
												name: "web",
												image: f.imageDigest,
												ports: [{ name: "http", port: 8080, targetPort: 8080 }],
											},
										],
									},
								},
							},
						},
						{
							apiVersion: "v1",
							kind: "Service",
							metadata: {
								name: "web",
								annotations: { "agent-infra.agora.io/entry": "true" },
							},
							spec: {
								type: "ClusterIP",
								selector: { app: "web" },
								ports: [{ name: "http", port: 8080, targetPort: 8080 }],
							},
						},
					],
				}),
			},
		});
		expect(result).toEqual({
			schemaVersion: 1,
			agentId: request.agentId,
			requestId: request.requestId,
			status: "rejected",
		});
		expect(f.fetch).not.toHaveBeenCalled();
	});

	it("admits a directory template through private Harbor and keeps caller images on GHCR", async () => {
		const f = fixture();
		const template = f.input.templates[0];
		if (!template) throw new Error("Expected template");
		const privateReads: string[] = [];
		let rejectToken = false;
		const loadCredentials = vi.fn(async () => ({
			username: "reader",
			password: "synthetic-private-password",
		}));
		const admissions = createDeploymentAdmissionsV1({
			...f.input,
			templates: [
				{
					...template,
					imageReference: `harbor.example/agents/codex@${f.imageDigest}`,
				},
			],
			registry: {
				...f.input.registry,
				endpoint: "https://ghcr.io",
				imageReferencePrefix: "ghcr.io",
				standardTemplates: {
					endpoint: "https://harbor.example",
					imageReferencePrefix: "harbor.example",
					repositories: ["agents/codex"],
					authentication: {
						realm: "https://auth.example/token",
						service: "harbor",
						loadCredentials,
					},
				},
				async fetch(input, init) {
					const url = new URL(
						input instanceof Request ? input.url : input.toString(),
					);
					const auth = new Headers(init?.headers).get("authorization");
					privateReads.push(url.origin);
					if (url.origin === "https://auth.example") {
						expect(auth).toBe(
							`Basic ${Buffer.from("reader:synthetic-private-password").toString("base64")}`,
						);
						if (rejectToken) return new Response(null, { status: 403 });
						return Response.json({ token: "synthetic-private-token" });
					}
					if (
						url.origin === "https://harbor.example" &&
						auth !== "Bearer synthetic-private-token"
					) {
						return new Response(null, {
							status: 401,
							headers: {
								"www-authenticate":
									'Bearer realm="https://auth.example/token",service="harbor",scope="repository:agents/codex:pull"',
							},
						});
					}
					url.pathname = url.pathname.replace(
						"/v2/agents/codex/",
						"/v2/codex/",
					);
					return f.fetch(url, init);
				},
			},
		});
		const events: OperationalEvent[] = [];
		const app = new Hono();
		app.use(
			"*",
			createHttpObservability({ record: (event) => events.push(event) }),
		);
		app.get("/admission", async (context) => {
			const result = await admissions.imageAdmission.admitImage({
				...request,
				requested: {
					kind: "standard",
					templateId: "codex",
					templateRevision: f.templateRevision,
				},
			});
			return context.json(result);
		});
		const standard = (await (
			await app.request("/admission")
		).json()) as Awaited<
			ReturnType<typeof admissions.imageAdmission.admitImage>
		>;
		expect(standard).toMatchObject({
			status: "admitted",
			source: { kind: "standard", imageDigest: f.imageDigest },
		});
		if (standard.status !== "admitted")
			throw new Error("Expected private admission");
		const models = await admissions.modelAdmission.admitModels({
			...request,
			current: null,
			requested: modelInput(),
		});
		if (models.status !== "admitted")
			throw new Error("Expected admitted model");
		const transaction = new FakeAgentConfigurationTransactionV1({
			schemaVersion: 2,
			agentId: request.agentId,
			revision: 1,
			source: standard.source,
			modelConfiguration: models.configuration,
			environment: [],
			secrets: [],
			channels: [],
			channelRevision: "channels-a",
		});
		const core = createAgentConfigurationUseCaseV1({
			...admissions,
			transaction,
			authorizationAdmission: {
				authorize: async (input) => ({
					schemaVersion: 1,
					status: "admitted",
					agentId: input.agentId,
					actorId: input.actorId,
					authorizationRevision: "authorization_9",
				}),
			},
		});
		await core.update(
			{
				...request,
				schemaVersion: 2,
				idempotencyKey: "private-admission-audit",
				changes: { environment: [{ name: "LANG", value: "en" }] },
			},
			{
				schemaVersion: 1,
				actorId: actor.userId,
				rawRequestDigest: "0".repeat(64),
			},
		);
		expect(transaction.snapshot().auditCount).toBe(1);
		rejectToken = true;
		const denied = await (await app.request("/admission")).json();
		expect(denied).toMatchObject({ status: "rejected" });
		expect(events.at(-1)).toMatchObject({
			failureStep: "application.image.image_not_admitted",
		});
		expect(
			JSON.stringify([
				events,
				transaction.snapshot().lastPlan?.auditEvent,
				standard,
				denied,
			]),
		).not.toMatch(/synthetic-private|test-reader|Basic |Bearer /u);
		privateReads.length = 0;
		loadCredentials.mockClear();
		const spoofed = await admissions.imageAdmission.admitImage({
			...request,
			requested: {
				kind: "custom",
				interactionMode: "platform-adapter",
				imageReference: `harbor.example/agents/codex@${f.imageDigest}`,
			},
		});
		expect(spoofed.status).toBe("rejected");
		expect(privateReads).toEqual([]);
		expect(loadCredentials).not.toHaveBeenCalled();
	});

	it("rejects images outside the repository the Worker can actually deploy", async () => {
		const { input, fetch } = fixture();
		const admissions = createDeploymentAdmissionsV1({
			...input,
			imageRepository: "registry.example.test/agents/codex",
		});
		const result = await admissions.imageAdmission.admitImage({
			...request,
			requested: {
				kind: "custom",
				imageReference: "registry.example.test/agents/other:latest",
				interactionMode: "platform-adapter",
			},
		});
		expect(result.status).toBe("rejected");
		expect(fetch).not.toHaveBeenCalled();
		expect(() =>
			createDeploymentAdmissionsV1({
				...input,
				imageRepository: "registry.example.test/agents/other",
			}),
		).toThrow("PLATFORM_DEPLOYMENT_ADMISSION_CONFIGURATION_INVALID");
	});
	it("keeps explicitly bound standard repositories alongside the custom multi-service repository", async () => {
		const f = fixture();
		const custom = fixture("self-managed");
		const template = f.input.templates[0];
		if (!template?.modelBinding) throw new Error("fixture binding missing");
		const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
			const url = new URL(
				input instanceof Request ? input.url : input.toString(),
			);
			if (url.pathname.startsWith("/v2/custom/")) {
				url.pathname = url.pathname.replace("/v2/custom/", "/v2/codex/");
				return custom.fetch(url, init);
			}
			return f.fetch(input, init);
		});
		const admissions = createDeploymentAdmissionsV1({
			...f.input,
			registry: { ...f.input.registry, fetch },
			imageRepository: "registry.example.test/agents/custom",
			templates: [
				{
					...template,
					modelBinding: {
						...template.modelBinding,
						imageRepository: "registry.example.test/agents/codex",
					},
				},
			],
		});
		const standard = await admissions.imageAdmission.admitImage({
			...request,
			requested: { kind: "standard", templateId: "codex" },
		});
		expect(standard.status).toBe("admitted");
		const multi = await admissions.imageAdmission.admitImage(
			multiServiceRequest(twoServiceManifest(custom.imageDigest)),
		);
		expect(multi.status).toBe("admitted");
		const paths = fetch.mock.calls.map(([input]) =>
			decodeURIComponent(
				new URL(input instanceof Request ? input.url : input.toString())
					.pathname,
			),
		);
		expect(paths).toContain(`/v2/codex/manifests/${f.imageDigest}`);
		expect(paths).toContain(`/v2/custom/manifests/${custom.imageDigest}`);
		fetch.mockClear();
		const outside = await admissions.imageAdmission.admitImage({
			...request,
			requested: {
				kind: "custom",
				interactionMode: "platform-adapter",
				imageReference: `registry.example.test/agents/outside@${f.imageDigest}`,
			},
		});
		expect(outside.status).toBe("rejected");
		expect(fetch).not.toHaveBeenCalled();
	});
	it.each(["malformed-repository", "digest-mismatch", "template-mismatch"])(
		"rejects invalid explicit template binding %s before registry access",
		(scenario) => {
			const f = fixture();
			const template = f.input.templates[0];
			if (!template?.modelBinding) throw new Error("fixture binding missing");
			const binding = {
				...template.modelBinding,
				imageRepository: "registry.example.test/agents/codex",
			};
			if (scenario === "malformed-repository")
				binding.imageRepository = "https://registry.example.test/agents/codex";
			if (scenario === "digest-mismatch")
				binding.imageDigest = `sha256:${"f".repeat(64)}`;
			if (scenario === "template-mismatch")
				binding.templateId = "another-template";
			expect(() =>
				createDeploymentAdmissionsV1({
					...f.input,
					imageRepository: "registry.example.test/agents",
					templates: [{ ...template, modelBinding: binding }],
				}),
			).toThrow("PLATFORM_DEPLOYMENT_ADMISSION_CONFIGURATION_INVALID");
			expect(f.fetch).not.toHaveBeenCalled();
		},
	);
	it.each([
		["missing", { codexModelProfiles: undefined }],
		["empty", { codexModelProfiles: [] }],
		[
			"on a template without a model binding",
			{ modelBinding: undefined, codexModelProfiles: [] },
		],
	] as const)(
		"accepts and ignores legacy codexModelProfiles that are %s (ADR-0029)",
		(_name, change) => {
			const { input } = fixture();
			const [template] = input.templates;
			if (!template) throw new Error("fixture template missing");
			expect(() =>
				createDeploymentAdmissionsV1({
					...input,
					templates: [{ ...template, ...change }],
				}),
			).not.toThrow();
		},
	);
	it("keeps the generic configuration error for non-profile problems (#2382)", () => {
		const { input } = fixture();
		let caught: unknown;
		try {
			createDeploymentAdmissionsV1({
				...input,
				imageRepository: "registry.example.test/agents/other",
			});
		} catch (error) {
			caught = error;
		}
		expect((caught as Error).message).toBe(
			"PLATFORM_DEPLOYMENT_ADMISSION_CONFIGURATION_INVALID",
		);
		expect(deploymentDiagnosticV1(caught)).toBeUndefined();
	});
	it.each([
		[
			"reserved default",
			[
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
		],
		[
			"duplicate custom IDs",
			[
				{
					profileId: "small",
					displayName: "Small",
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
				{
					profileId: "small",
					displayName: "Small again",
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
		],
	] as const)(
		"rejects %s in both admission and browser projection",
		(_label, profiles) => {
			const { input } = fixture();
			expect(() =>
				createDeploymentAdmissionsV1({
					...input,
					multiServiceResourceProfiles: profiles,
				}),
			).toThrow("PLATFORM_DEPLOYMENT_ADMISSION_CONFIGURATION_INVALID");
			expect(() =>
				createDeploymentConfigurationProjectionV2({
					templates: input.templates,
					modelCatalog: input.modelCatalog,
					multiServiceResourceProfiles: profiles,
				}),
			).toThrow("PLATFORM_DEPLOYMENT_ADMISSION_CONFIGURATION_INVALID");
		},
	);
	it("binds actual OCI content and policy evidence to the trusted actor and template", async () => {
		const { input, authorize, imageDigest, fetch, templateRevision } =
			fixture();
		const admissions = createDeploymentAdmissionsV1(input);
		const result = await admissions.imageAdmission.admitImage({
			...request,
			requested: {
				kind: "standard",
				templateId: "codex",
				templateRevision,
			},
		});
		expect(result).toMatchObject({
			schemaVersion: 1,
			status: "admitted",
			agentId: request.agentId,
			requestId: request.requestId,
			source: {
				kind: "standard",
				templateId: "codex",
				imageDigest,
				connectionEnabled: false,
				allowedEnvironmentKeys: ["LANG"],
			},
		});
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(authorize).toHaveBeenCalledWith(
			{
				...request,
				subjectRef: "alice",
				imageReference: input.templates[0]?.imageReference,
				immutableDigest: imageDigest,
				usage: "standard-template",
				admissionPolicyRef: "policy-a",
			},
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		authorize.mockResolvedValueOnce({
			status: "admitted",
			decisionRef: "decision-b",
			evaluatedAt: "2026-09-14T00:00:00Z",
		});
		const changed = await admissions.imageAdmission.admitImage({
			...request,
			requested: {
				kind: "standard",
				templateId: "codex",
				templateRevision,
			},
		});
		if (result.status !== "admitted" || changed.status !== "admitted")
			throw new Error("Expected actual registry admission");
		expect(changed.source.admissionRevision).not.toBe(
			result.source.admissionRevision,
		);
	});

	it("preserves self-managed identity responsibility and rejects interaction-mode mismatch", async () => {
		const { input, authorize } = fixture("self-managed", true);
		// 平台身份入口只在部署提供时可用（#3034）；这里覆盖已提供的部署，行为保持不变。
		const admissions = createDeploymentAdmissionsV1({
			...input,
			platformIdentityEntryAvailable: true,
		});
		const imageReference = input.templates[0]?.imageReference ?? "";
		expect(
			await admissions.imageAdmission.admitImage({
				...request,
				requested: {
					kind: "custom",
					imageReference,
					interactionMode: "self-managed",
					identityResponsibility: "platform-managed",
				},
			}),
		).toMatchObject({
			status: "admitted",
			source: {
				kind: "custom",
				interactionMode: "self-managed",
				identityResponsibility: "platform-managed",
				connectionEnabled: false,
			},
		});
		expect(authorize.mock.calls[0]?.[0].usage).toBe("custom-agent");
		const snapshotBinding = { snapshotId: "snapshot_01", name: "repo" };
		const withSnapshot = await admissions.imageAdmission.admitImage({
			...request,
			requested: {
				kind: "custom",
				imageReference,
				interactionMode: "self-managed",
				identityResponsibility: "self-managed",
				workspaceSnapshots: [snapshotBinding],
			},
		});
		expect(withSnapshot).toMatchObject({
			status: "admitted",
			source: { workspaceSnapshots: [snapshotBinding] },
		});
		for (const requested of [
			{ kind: "standard", templateId: "codex" } as const,
			{
				kind: "custom",
				imageReference,
				interactionMode: "platform-adapter",
			} as const,
		])
			expect(
				await admissions.imageAdmission.admitImage({ ...request, requested }),
			).toMatchObject({ status: "rejected" });
	});

	describe("platform identity entry deployment capability (#3034)", () => {
		it.each([
			["omitted", undefined],
			["false", false],
		] as const)(
			"rejects a platform-managed self-managed entry before the registry when the capability is %s",
			async (_label, platformIdentityEntryAvailable) => {
				const { input, authorize, fetch } = fixture("self-managed");
				const admissions = createDeploymentAdmissionsV1({
					...input,
					...(platformIdentityEntryAvailable === undefined
						? {}
						: { platformIdentityEntryAvailable }),
				});
				const imageReference = input.templates[0]?.imageReference ?? "";
				expect(
					await admissions.imageAdmission.admitImage({
						...request,
						requested: {
							kind: "custom",
							imageReference,
							interactionMode: "self-managed",
							identityResponsibility: "platform-managed",
						},
					}),
				).toEqual({
					schemaVersion: 1,
					agentId: request.agentId,
					requestId: request.requestId,
					status: "rejected",
					reason: "platform_identity_entry_unavailable",
				});
				expect(fetch).not.toHaveBeenCalled();
				expect(authorize).not.toHaveBeenCalled();
			},
		);

		it("still admits a self-validated entry and other sources without the capability", async () => {
			const { input } = fixture("self-managed");
			const admissions = createDeploymentAdmissionsV1(input);
			const imageReference = input.templates[0]?.imageReference ?? "";
			expect(
				await admissions.imageAdmission.admitImage({
					...request,
					requested: {
						kind: "custom",
						imageReference,
						interactionMode: "self-managed",
						identityResponsibility: "self-managed",
					},
				}),
			).toMatchObject({
				status: "admitted",
				source: {
					interactionMode: "self-managed",
					identityResponsibility: "self-managed",
				},
			});
		});

		it("still requires a current identity before reporting the capability", async () => {
			const { input, fetch } = fixture("self-managed");
			const admissions = createDeploymentAdmissionsV1({
				...input,
				currentIdentity: vi.fn(async () => {
					throw new Error("identity unavailable");
				}),
			});
			await expect(
				admissions.imageAdmission.admitImage({
					...request,
					requested: {
						kind: "custom",
						imageReference: input.templates[0]?.imageReference ?? "",
						interactionMode: "self-managed",
						identityResponsibility: "platform-managed",
					},
				}),
			).rejects.toThrow("PLATFORM_DEPLOYMENT_IDENTITY_UNAVAILABLE");
			expect(fetch).not.toHaveBeenCalled();
		});

		it("rejects a non-boolean capability as invalid deployment configuration", () => {
			const { input } = fixture("self-managed");
			expect(() =>
				createDeploymentAdmissionsV1({
					...input,
					platformIdentityEntryAvailable: "true" as never,
				}),
			).toThrow("PLATFORM_DEPLOYMENT_ADMISSION_CONFIGURATION_INVALID");
		});
	});

	it("rejects absent templates, corrupt OCI content, registry denial and unsupported Connection claims", async () => {
		const f = fixture();
		const admissions = createDeploymentAdmissionsV1(f.input);
		const selection = { kind: "standard", templateId: "codex" } as const;
		expect(
			await admissions.imageAdmission.admitImage({
				...request,
				requested: { kind: "standard", templateId: "other" },
			}),
		).toMatchObject({ status: "rejected" });
		expect(f.fetch).not.toHaveBeenCalled();
		f.authorize.mockResolvedValueOnce({ status: "rejected" });
		expect(
			await admissions.imageAdmission.admitImage({
				...request,
				requested: selection,
			}),
		).toMatchObject({ status: "rejected" });
		f.fetch.mockResolvedValueOnce(
			new Response("invalid", {
				headers: {
					"content-type": manifestMediaType,
					"docker-content-digest": f.imageDigest,
				},
			}),
		);
		expect(
			await admissions.imageAdmission.admitImage({
				...request,
				requested: selection,
			}),
		).toMatchObject({ status: "rejected" });
		const connectionClaim = createDeploymentAdmissionsV1({
			...f.input,
			templates: f.input.templates.map((t) => ({
				...t,
				connectionEnabled: true,
			})),
		});
		expect(
			await connectionClaim.imageAdmission.admitImage({
				...request,
				requested: selection,
			}),
		).toMatchObject({ status: "rejected" });
	});

	it("rejects standard templates without validation evidence before registry admission", async () => {
		const f = fixture();
		const template = f.input.templates[0];
		if (!template) throw new Error();
		const { loadValidation, ...unverifiedTemplate } = template;
		void loadValidation;
		const admissions = createDeploymentAdmissionsV1({
			...f.input,
			templates: [unverifiedTemplate],
		});

		expect(
			await admissions.imageAdmission.admitImage({
				...request,
				requested: { kind: "standard", templateId: "codex" },
			}),
		).toMatchObject({ status: "rejected" });
		expect(f.fetch).not.toHaveBeenCalled();
		expect(f.authorize).not.toHaveBeenCalled();
	});

	it("keeps simultaneous request identities isolated through real registry policy awaits", async () => {
		const f = fixture();
		const scope = createDeploymentIdentityScope({
			async resolve(req) {
				await Promise.resolve();
				return { ...actor, userId: new URL(req.url).pathname.slice(1) };
			},
			async hydrateUsers() {
				return [];
			},
		});
		const admissions = createDeploymentAdmissionsV1({
			...f.input,
			currentIdentity: scope.currentIdentity,
		});
		await Promise.all(
			["alice", "bob"].map((user) =>
				scope.requestScope(
					new Request(`https://platform.example.test/${user}`),
					async () => {
						expect(
							await admissions.imageAdmission.admitImage({
								...request,
								requestId: user,
								requested: {
									kind: "standard",
									templateId: "codex",
									templateRevision: f.templateRevision,
								},
							}),
						).toMatchObject({ status: "admitted" });
					},
				),
			),
		);
		expect(
			f.authorize.mock.calls
				.map(([input]) => [input.requestId, input.subjectRef])
				.toSorted(),
		).toEqual([
			["alice", "alice"],
			["bob", "bob"],
		]);
		await expect(
			admissions.imageAdmission.admitImage({
				...request,
				requested: {
					kind: "standard",
					templateId: "codex",
					templateRevision: f.templateRevision,
				},
			}),
		).rejects.toThrow("PLATFORM_DEPLOYMENT_IDENTITY_UNAVAILABLE");
	});

	it("rechecks identity for every admission and sanitizes dependency failure", async () => {
		const f = fixture();
		const resolve = vi.fn(async (): Promise<IdentityContext> => actor);
		const a = createDeploymentAdmissionsV1({
			...f.input,
			currentIdentity: resolve,
		});
		await a.secretAdmission.admitSecrets({
			...request,
			current: [],
			requested: [],
		});
		resolve.mockRejectedValue(new Error("credential=synthetic-private-value"));
		const results = await Promise.allSettled([
			a.imageAdmission.admitImage({
				...request,
				requested: {
					kind: "standard",
					templateId: "codex",
					templateRevision: f.templateRevision,
				},
			}),
			a.modelAdmission.admitModels({
				...request,
				current: null,
				requested: modelInput(),
			}),
			a.secretAdmission.admitSecrets({
				...request,
				current: [],
				requested: [],
			}),
			a.channelAdmission.admitChannels({
				...request,
				current: [],
				requested: [],
			}),
		]);
		for (const result of results) {
			expect(result.status).toBe("rejected");
			if (result.status === "rejected")
				expect(result.reason.message).toBe(
					"PLATFORM_DEPLOYMENT_IDENTITY_UNAVAILABLE",
				);
		}
		expect(resolve).toHaveBeenCalledTimes(5);
		expect(f.fetch).not.toHaveBeenCalled();
		expect(f.load).not.toHaveBeenCalled();
	});

	it("uses one real catalog snapshot for all options and freezes its configured revision", async () => {
		const f = fixture();
		const config = { ...f.input.modelCatalog };
		const admissions = createDeploymentAdmissionsV1({
			...f.input,
			modelCatalog: config,
		});
		config.revision = "changed-after-assembly";
		const requested = modelInput();
		const first = requested.options[0];
		if (!first) throw new Error();
		const result = await admissions.modelAdmission.admitModels({
			...request,
			current: null,
			requested: {
				...requested,
				options: [
					first,
					{ ...first, optionId: "option-b", modelId: "model-b" },
				],
			},
		});
		expect(result).toMatchObject({
			status: "admitted",
			configuration: {
				catalogRevision: "catalog-a",
				defaultOptionId: "option-a",
			},
		});
		expect(f.load).toHaveBeenCalledTimes(1);
		if (result.status !== "admitted") throw new Error();
		expect(result.configuration.options).toHaveLength(2);
		const ids = result.configuration.options.map(
			(option) => option.credential.secretId,
		);
		expect(new Set(ids).size).toBe(2);
		for (const option of result.configuration.options)
			expect(option.credential).toEqual({
				secretId: expect.any(String),
				version: 1,
				isSet: true,
			});
		expect(JSON.stringify(result)).not.toContain("https://");
	});

	it("admits credential-free model selections for the keyless browser path", async () => {
		const f = fixture();
		const requested = {
			...modelInput(),
			options: modelInput().options.map(
				({ replaceCredential: _replaceCredential, ...option }) => option,
			),
		};
		const result = await createDeploymentAdmissionsV1(
			f.input,
		).keylessModelAdmission.admitModels({
			agentId: request.agentId,
			requestId: request.requestId,
			traceId: request.traceId,
			requested,
		});
		expect(result).toEqual({
			catalogRevision: "catalog-a",
			defaultOptionId: "option-a",
			defaultReasoningLevel: "medium",
			options: [
				{
					optionId: "option-a",
					endpointId: "endpoint-a",
					modelId: "model-a",
					reasoningLevels: ["high", "medium"],
				},
			],
		});
		const endpoint = f.catalog.endpoints[0];
		if (!endpoint) throw new Error();
		const admittedWithLegacyList = await createDeploymentAdmissionsV1({
			...f.input,
			modelCatalog: {
				...f.input.modelCatalog,
				load: async () => ({
					...f.catalog,
					endpoints: [
						{
							...endpoint,
							allowedModels: ["other-model"],
						},
					],
				}),
			},
		}).keylessModelAdmission.admitModels({
			agentId: request.agentId,
			requestId: request.requestId,
			traceId: request.traceId,
			requested,
		});
		expect(admittedWithLegacyList).toEqual(result);
	});

	it("admits standard API model selection before image admission supplies a digest", async () => {
		const f = fixture();
		const requested = {
			...modelInput(),
			options: modelInput().options.map(
				({ replaceCredential: _replaceCredential, ...option }) => option,
			),
		};
		const result = await createDeploymentAdmissionsV1(
			f.input,
		).keylessModelAdmission.admitModels({
			...request,
			source: {
				kind: "standard",
				templateId: "codex",
			} as AgentConfigurationSourceV1,
			requested,
		});
		expect(result).toMatchObject({
			catalogRevision: "catalog-a",
			defaultOptionId: "option-a",
			options: [{ modelId: "model-a", reasoningLevels: ["high", "medium"] }],
		});
	});

	it.each([
		"revision",
		"expired",
		"unavailable",
		"missing-endpoint",
		"reasoning",
	])("rejects a catalog %s violation", async (kind) => {
		const f = fixture();
		const endpoint = f.catalog.endpoints[0];
		if (!endpoint) throw new Error();
		if (kind === "revision") f.catalog.revision = "other-revision";
		if (kind === "expired") f.catalog.validUntil = Date.now() - 1;
		if (kind === "unavailable") endpoint.available = false;
		if (kind === "missing-endpoint") endpoint.endpointId = "other-endpoint";
		if (kind === "reasoning")
			endpoint.capabilities.reasoningLevels = ["medium"];
		expect(
			await createDeploymentAdmissionsV1(f.input).modelAdmission.admitModels({
				...request,
				current: null,
				requested: modelInput(),
			}),
		).toMatchObject({ status: "rejected" });
	});

	it("admits a Codex model outside any legacy profile when the catalog allows it (ADR-0029)", async () => {
		const f = fixture();
		const first = modelInput().options[0];
		if (!first) throw new Error("model fixture missing");
		const result = await createDeploymentAdmissionsV1(
			f.input,
		).modelAdmission.admitModels({
			...request,
			source: {
				kind: "standard" as const,
				templateId: "codex",
				imageDigest: f.imageDigest,
			} as AgentConfigurationSourceV1,
			current: null,
			requested: {
				...modelInput(),
				options: [{ ...first, modelId: "model-b" }],
			},
		});
		expect(result).toMatchObject({ status: "admitted" });
	});

	it("admits a Codex model and reasoning level covered by the fixed profile", async () => {
		const f = fixture();
		const result = await createDeploymentAdmissionsV1(
			f.input,
		).keylessModelAdmission.admitModels({
			...request,
			source: {
				kind: "standard",
				templateId: "codex",
				imageDigest: f.imageDigest,
			} as AgentConfigurationSourceV1,
			requested: {
				...modelInput(),
				options: modelInput().options.map(
					({ replaceCredential: _replaceCredential, ...option }) => option,
				),
			},
		});
		expect(result).toMatchObject({
			catalogRevision: "catalog-a",
			options: [{ modelId: "model-a", reasoningLevels: ["high", "medium"] }],
		});
	});

	it("admits saved-key model changes only for the committed Agent's scoped Codex binding", async () => {
		const f = fixture();
		const imageDigest = "sha256:" + "b".repeat(64);
		const source = {
			kind: "standard",
			templateId: "codex",
			imageDigest,
		} as AgentConfigurationSourceV1;
		const check = vi.fn(
			async (agentId: string, current: AgentConfigurationSourceV1) =>
				agentId === request.agentId &&
				current.imageDigest === source.imageDigest
					? {
							templateId: "codex",
							imageDigest,
							driver: "codex" as const,
							protocol: "openai-responses-v1" as const,
						}
					: null,
		);
		const models = createDeploymentAdmissionsV1(
			f.input,
			check,
		).keylessModelAdmission;
		const update = {
			...request,
			source,
			requested: {
				...modelInput(),
				options: modelInput().options.map(
					({ replaceCredential: _, ...option }) => option,
				),
			},
		};
		await expect(models.admitModels(update)).resolves.toMatchObject({
			catalogRevision: "catalog-a",
		});
		await expect(
			models.admitModels({ ...update, agentId: "different-agent" }),
		).resolves.toBeNull();
	});

	it("fails closed when a Codex source has no exact trusted template binding", async () => {
		const f = fixture();
		const result = await createDeploymentAdmissionsV1(
			f.input,
		).keylessModelAdmission.admitModels({
			...request,
			source: {
				kind: "standard",
				templateId: "codex",
				imageDigest: `sha256:${"b".repeat(64)}`,
			} as AgentConfigurationSourceV1,
			requested: {
				...modelInput(),
				options: modelInput().options.map(
					({ replaceCredential: _replaceCredential, ...option }) => option,
				),
			},
		});
		expect(result).toBeNull();
	});

	it("leaves model compatibility to save-time verification on the keyless path (ADR-0029)", async () => {
		const f = fixture();
		const first = modelInput().options[0];
		if (!first) throw new Error("model fixture missing");
		const keyless = createDeploymentAdmissionsV1(f.input).keylessModelAdmission;
		const source = {
			kind: "standard",
			templateId: "codex",
			imageDigest: f.imageDigest,
		} as AgentConfigurationSourceV1;
		const { replaceCredential: _replaceCredential, ...option } = first;
		// 端点没登记的档位也放行：档位由平台固定，能否使用由保存时真实请求判定。
		expect(
			await keyless.admitModels({
				...request,
				source,
				requested: {
					...modelInput(),
					options: [
						{ ...option, modelId: "model-b", reasoningLevels: ["low"] },
					],
					defaultReasoningLevel: "low",
				},
			}),
		).toMatchObject({
			options: [{ modelId: "model-b", reasoningLevels: ["low"] }],
		});
		// 部署旧名单以外的模型也进入 Relay 的实际校验。
		expect(
			await keyless.admitModels({
				...request,
				source,
				requested: {
					...modelInput(),
					options: [{ ...option, modelId: "gpt-6.1-sol" }],
				},
			}),
		).toMatchObject({ options: [{ modelId: "gpt-6.1-sol" }] });
	});

	it.each(["registry", "policy"] as const)(
		"keeps a temporary image %s failure retryable and observable",
		async (kind) => {
			const f = fixture();
			if (kind === "registry")
				f.fetch.mockRejectedValue(new Error("PRIVATE_REGISTRY_CREDENTIAL"));
			else
				f.authorize.mockRejectedValue(new Error("PRIVATE_POLICY_CREDENTIAL"));
			const a = createDeploymentAdmissionsV1(f.input);
			const events: OperationalEvent[] = [];
			const app = new Hono();
			app.use(
				"*",
				createHttpObservability({ record: (event) => events.push(event) }),
			);
			app.get("/admission", async (context) => {
				try {
					await a.imageAdmission.admitImage({
						...request,
						requested: { kind: "standard", templateId: "codex" },
					});
					return context.text("rejected", 409);
				} catch {
					return context.text("unavailable", 503);
				}
			});
			expect((await app.request("/admission")).status).toBe(503);
			expect(events[0]).toMatchObject({
				failureStep:
					kind === "registry"
						? "application.image.image_registry_unavailable"
						: "application.image.image_admission_policy_unavailable",
			});
			expect(JSON.stringify(events)).not.toMatch(
				/PRIVATE_|credential|models\.example/,
			);
		},
	);

	it("does not turn a keyless catalog dependency failure into a terminal selection rejection", async () => {
		const f = fixture();
		f.load.mockRejectedValue(new Error("PRIVATE_CATALOG_CREDENTIAL"));
		await expect(
			createDeploymentAdmissionsV1(f.input).keylessModelAdmission.admitModels({
				...request,
				source: {
					kind: "standard",
					templateId: "codex",
					imageDigest: f.imageDigest,
				} as AgentConfigurationSourceV1,
				requested: {
					...modelInput(),
					options: modelInput().options.map(
						({ replaceCredential: _replaceCredential, ...option }) => option,
					),
				},
			}),
		).rejects.toThrow(/^PLATFORM_DEPLOYMENT_MODEL_ADMISSION_UNAVAILABLE$/);
	});

	it.each(["before", "after"] as const)(
		"keeps a template loader failure %s the Registry read retryable",
		async (when) => {
			const f = fixture();
			const template = f.input.templates[0];
			if (!template?.loadValidation)
				throw new Error("missing validation fixture");
			const validation = await template.loadValidation(
				AbortSignal.timeout(1_000),
			);
			const loadValidation = vi
				.fn()
				.mockRejectedValue(new Error("PRIVATE_VALIDATION_FILE"));
			if (when === "after") loadValidation.mockResolvedValueOnce(validation);
			const input = {
				...f.input,
				templates: [{ ...template, loadValidation }],
			};
			await expect(
				createDeploymentAdmissionsV1(input).imageAdmission.admitImage({
					...request,
					requested: { kind: "standard", templateId: "codex" },
				}),
			).rejects.toThrow(
				/^PLATFORM_DEPLOYMENT_TEMPLATE_VALIDATION_UNAVAILABLE$/,
			);
		},
	);

	it("reports unavailable catalog loading without leaking source errors", async () => {
		const f = fixture();
		f.load.mockRejectedValue(new Error("private endpoint and credential"));
		await expect(
			createDeploymentAdmissionsV1(f.input).modelAdmission.admitModels({
				...request,
				current: null,
				requested: modelInput(),
			}),
		).rejects.toThrow(/^PLATFORM_DEPLOYMENT_MODEL_ADMISSION_UNAVAILABLE$/);
	});

	it("retains and versions model Secret metadata without receiving plaintext", async () => {
		const a = createDeploymentAdmissionsV1(fixture().input);
		const current: AgentConfigurationModelV1 = {
			...modelInput(),
			catalogRevision: "catalog-a",
			options: [
				{
					optionId: "option-a",
					endpointId: "endpoint-a",
					modelId: "model-a",
					reasoningLevels: ["medium", "high"],
					credential: { secretId: "credential-a", version: 4, isSet: true },
				},
			],
		};
		for (const replace of [false, true]) {
			const result = await a.modelAdmission.admitModels({
				...request,
				current,
				requested: modelInput(replace),
			});
			expect(result).toMatchObject({
				status: "admitted",
				configuration: {
					options: [
						{
							credential: {
								secretId: "credential-a",
								version: replace ? 5 : 4,
								isSet: true,
							},
						},
					],
				},
			});
		}
		expect(current.options[0]?.credential.version).toBe(4);
		expect(
			await a.modelAdmission.admitModels({
				...request,
				current: null,
				requested: modelInput(false),
			}),
		).toMatchObject({ status: "rejected" });
	});

	it("only allocates requested Secret replacements, preserving Secret identity and current data", async () => {
		const a = createDeploymentAdmissionsV1(fixture().input);
		const current = [
			{
				name: "EXISTING",
				secretId: "secret-a",
				version: 7,
				isSet: true as const,
			},
			{
				name: "UNCHANGED",
				secretId: "secret-b",
				version: 1,
				isSet: true as const,
			},
		];
		const result = await a.secretAdmission.admitSecrets({
			...request,
			current,
			requested: [
				{ name: "NEW", replace: true },
				{ name: "EXISTING", replace: true },
			],
		});
		expect(result).toMatchObject({
			status: "admitted",
			secrets: [
				{ name: "EXISTING", secretId: "secret-a", version: 8, isSet: true },
				{ name: "NEW", secretId: expect.any(String), version: 1, isSet: true },
			],
		});
		expect(current[0]?.version).toBe(7);
		await expect(
			a.secretAdmission.admitSecrets({
				...request,
				current,
				requested: [{ name: "AGENT_INFRA_PRIVATE_KEY", replace: true }],
			}),
		).rejects.toThrow();
	});

	it("allows disabling an unregistered managed bot without callback deployment", async () => {
		const f = fixture();
		const a = createDeploymentAdmissionsV1(f.input);
		expect(
			await a.channelAdmission.admitChannels({
				...request,
				current: [{ kind: "wecom_bot", bindingReference: "managed-session" }],
				requested: [{ kind: "wecom_bot", enabled: false }],
			}),
		).toMatchObject({ status: "admitted", channels: [] });
	});

	it("registers channel bindings for the exact Agent and actor, including retained bindings", async () => {
		const f = fixture();
		const channel = { kind: "wecom_bot", bindingReference: "bot-a" } as const;
		const a = createDeploymentAdmissionsV1(f.input);
		expect(
			await a.channelAdmission.admitChannels({
				...request,
				current: [],
				requested: [{ ...channel, enabled: true }],
			}),
		).toMatchObject({ status: "admitted", channels: [channel] });
		expect(
			await a.channelAdmission.admitChannels({
				...request,
				current: [channel],
				requested: [],
			}),
		).toMatchObject({ status: "admitted", channels: [channel] });
		expect(
			await a.channelAdmission.admitChannels({
				...request,
				agentId: "agent-other",
				current: [channel],
				requested: [],
			}),
		).toMatchObject({ status: "rejected" });
		expect(
			await a.channelAdmission.admitChannels({
				...request,
				current: [],
				requested: [
					{
						kind: "wecom_bot",
						enabled: true,
						bindingReference: "not-registered",
					},
				],
			}),
		).toMatchObject({ status: "rejected" });
		const otherActor = createDeploymentAdmissionsV1({
			...f.input,
			currentIdentity: async () => ({ ...actor, userId: "bob" }),
		});
		expect(
			await otherActor.channelAdmission.admitChannels({
				...request,
				current: [channel],
				requested: [],
			}),
		).toMatchObject({ status: "rejected" });
		expect(
			await a.channelAdmission.admitChannels({
				...request,
				current: [channel],
				requested: [{ kind: "wecom_bot", enabled: false }],
			}),
		).toMatchObject({ status: "admitted", channels: [] });
	});

	it("binds empty-channel evidence to the actual deployment policy and Agent", async () => {
		const f = fixture();
		const admit = (policy: string, agentId: string = request.agentId) =>
			createDeploymentAdmissionsV1({
				...f.input,
				channelPolicy: { revision: policy, bindings: [] },
			}).channelAdmission.admitChannels({
				...request,
				agentId,
				current: [],
				requested: [],
			});
		const first = await admit("policy-a");
		const changed = await admit("policy-b");
		const other = await admit("policy-a", "agent-b");
		if (
			first.status !== "admitted" ||
			changed.status !== "admitted" ||
			other.status !== "admitted"
		)
			throw new Error();
		expect(first.channels).toEqual([]);
		expect(first.channelRevision).not.toBe(changed.channelRevision);
		expect(first.channelRevision).not.toBe(other.channelRevision);
	});

	it.each([
		"model-revision",
		"channel-revision",
		"policy",
		"unpinned",
		"duplicate-template",
		"driver-binding",
		"invalid-binding",
	])("rejects invalid deployment configuration: %s", (kind) => {
		const f = fixture();
		const template = f.input.templates[0];
		if (!template) throw new Error();
		const input: DeploymentAdmissionInputV1 = {
			...f.input,
			...(kind === "model-revision"
				? { modelCatalog: { ...f.input.modelCatalog, revision: "" } }
				: {}),
			...(kind === "channel-revision"
				? { channelPolicy: { ...f.input.channelPolicy, revision: "" } }
				: {}),
			...(kind === "policy"
				? { registry: { ...f.input.registry, admissionPolicyRef: "" } }
				: {}),
			...(kind === "unpinned"
				? {
						templates: [
							{
								...template,
								imageReference: "registry.example.test/agents/codex:mutable",
							},
						],
					}
				: {}),
			...(kind === "duplicate-template"
				? { templates: [template, template] }
				: {}),
			...(kind === "driver-binding"
				? {
						templates: [
							{
								...template,
								modelBinding: {
									templateId: "codex",
									imageDigest: template.imageDigest,
									driver: "pi",
									protocol: "anthropic-messages-v1",
								},
							},
						],
					}
				: {}),
			...(kind === "invalid-binding"
				? {
						channelPolicy: {
							revision: "policy-a",
							bindings: [
								{
									kind: "wecom_bot",
									bindingReference: "bot-a",
									agentId: "agent-a",
									actorIds: [],
								},
							],
						},
					}
				: {}),
		};
		expect(() => createDeploymentAdmissionsV1(input)).toThrow(
			/^PLATFORM_DEPLOYMENT_ADMISSION_CONFIGURATION_INVALID$/,
		);
		expect(f.fetch).not.toHaveBeenCalled();
	});
});

it("rejects browser IDs that collide with the API Registry reference namespace", async () => {
	const f = fixture();
	const principal = { kind: "application" as const, id: "alice" };
	const reference = `api-subject-${createHash("sha256").update(JSON.stringify(principal)).digest("hex")}`;
	const browser = createDeploymentAdmissionsV1({
		...f.input,
		currentIdentity: async () => ({ ...actor, userId: reference }),
	});
	await expect(
		browser.imageAdmission.admitImage({
			...request,
			requested: {
				kind: "standard",
				templateId: "codex",
				templateRevision: f.templateRevision,
			},
		}),
	).rejects.toThrow("PLATFORM_DEPLOYMENT_IDENTITY_UNAVAILABLE");
	expect(f.authorize).not.toHaveBeenCalled();
	expect(f.fetch).not.toHaveBeenCalled();
	const api = createDeploymentAdmissionsV1({
		...f.input,
		currentIdentity: undefined,
		currentApiPrincipal: async () => principal,
	});
	expect(
		await api.imageAdmission.admitImage({
			...request,
			requested: {
				kind: "standard",
				templateId: "codex",
				templateRevision: f.templateRevision,
			},
		}),
	).toMatchObject({ status: "admitted" });
	expect(f.authorize.mock.calls[0]?.[0].subjectRef).toBe(reference);
});
