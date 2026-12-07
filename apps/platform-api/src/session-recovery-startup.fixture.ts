import { createHash, randomUUID } from "node:crypto";
import {
	SessionRecoveryInstallationMaterialV1Schema,
	SessionRecoveryPlanV1Schema,
	SessionRecoveryRequestV1Schema,
	SessionRecoveryWriterReadbackV1Schema,
	sessionComputeRecoveryAudienceV1,
	sessionRecoveryArtifactNameV1,
} from "@agent-infra/contracts/pilot";
import { validateAgentWorkloadDesiredV1 } from "@agent-infra/contracts/workload";
import {
	createFakeModelCatalogAdapterV1,
	projectRuntimeModelConfigurationV4,
} from "@agent-infra/model-catalog";
import {
	decodeAgentConfigurationRecordV3,
	type WorkloadExecutionCapacityV1,
	type WorkloadResourceConfigurationV1,
} from "@agent-infra/platform-core";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type postgres from "postgres";
import { z } from "zod";
import { catalogFixture } from "../../../packages/model-catalog/src/catalog.fixture.js";
import { workloadDesiredFixture } from "../../platform-worker/src/kubernetes.fixture.js";

export const recoveryReserveAgentId = "recovery-reserve-agent";

export async function seedStartupRecoveryReserve(
	pg: postgres.Sql,
	capacity: WorkloadExecutionCapacityV1,
) {
	const agentId = recoveryReserveAgentId;
	const { imageDigest } = capacity;
	const binding = {
		templateId: "codex",
		imageDigest,
		driver: "codex" as const,
		protocol: "openai-responses-v1" as const,
	};
	const configuration = decodeAgentConfigurationRecordV3({
		schemaVersion: 3,
		agentId,
		revision: 1,
		source: {
			kind: "standard",
			templateId: "codex",
			imageDigest,
			admissionRevision: "admitted",
			allowedEnvironmentKeys: [],
			allowedSecretKeys: [],
			platformManagedKeys: [],
			connectionEnabled: false,
		},
		modelConfiguration: {
			catalogRevision: "catalog-a",
			options: [
				{
					optionId: "primary",
					endpointId: "endpoint-a",
					modelId: "model-a",
					reasoningLevels: ["high"],
				},
			],
			defaultOptionId: "primary",
			defaultReasoningLevel: "high",
		},
		environment: [],
		secrets: [],
		channels: [],
		channelRevision: "channels-a",
	});
	const modelProjection = await projectRuntimeModelConfigurationV4({
		configuration,
		standardTemplateBinding: binding,
		catalog: createFakeModelCatalogAdapterV1(catalogFixture()),
		signal: AbortSignal.timeout(1000),
	});
	const desired = workloadDesiredFixture(1, agentId, "internal-only");
	const deployment = validateAgentWorkloadDesiredV1({
		...desired,
		imageDigest,
		registryAdmission: {
			...desired.registryAdmission,
			immutableDigest: imageDigest,
			policyEvidence: {
				...desired.registryAdmission.policyEvidence,
				imageDigest,
			},
		},
	});
	const version = {
		configuration,
		deployment,
		modelProjection,
		executionCapacity: capacity,
	};
	const state = {
		schemaVersion: 1,
		agentId,
		sourceConfigurationRevision: 1,
		sourceLifecycleRevision: 1,
		revision: 1,
		fence: 1,
		phase: "ready",
		candidate: version,
		verified: version,
		verifiedRevision: 1,
		identity: { uid: "workload-reserve-fixture", generation: 1 },
		rollback: false,
		failureCode: null,
		attempts: 0,
	};
	await pg`insert into platform.agents(id,current_configuration_revision,authorization_revision) values(${agentId},1,'agent-1')`;
	await pg`insert into platform.agent_configuration_revisions(agent_id,revision,runtime_revision,source_reference,created_at,configuration) values(${agentId},1,1,'codex',now(),${pg.json(configuration as unknown as postgres.JSONValue)})`;
	await pg`insert into platform.agent_applications(id,agent_id,applicant_id,name,description,status,trace_id,request_id,submitted_at,management_revision,approval_revision,desired_state,service_availability,workload_revision,fence) values('application-reserve-fixture',${agentId},'fixture-owner','Agent','Synthetic','available','trace','request',now(),1,1,'running','ready',1,1)`;
	await pg`insert into platform.agent_owners(agent_id,owner_id,created_at) values(${agentId},'fixture-owner',now())`;
	await pg`insert into platform.workload_reconciliations(agent_id,revision,state,next_attempt_at) values(${agentId},1,${pg.json(state as unknown as postgres.JSONValue)},now())`;
	return binding;
}

const manifest = z.looseObject({
	kind: z.string(),
	metadata: z.looseObject({
		name: z.string(),
		labels: z.record(z.string(), z.string()).optional(),
	}),
});
const deployment = manifest.extend({
	spec: z.looseObject({
		template: z.looseObject({
			spec: z.looseObject({
				containers: z.array(
					z.looseObject({
						name: z.string(),
						env: z
							.array(
								z.looseObject({
									name: z.string(),
									valueFrom: z
										.looseObject({
											fieldRef: z.object({ fieldPath: z.string() }).optional(),
											secretKeyRef: z
												.looseObject({ name: z.string(), key: z.string() })
												.optional(),
										})
										.optional(),
								}),
							)
							.optional(),
					}),
				),
				volumes: z.array(
					z.looseObject({
						name: z.string(),
						secret: z.looseObject({ secretName: z.string() }).optional(),
					}),
				),
			}),
		}),
	}),
});
type Manifest = z.infer<typeof manifest>;

export const startupRecoveryManifests = z.array(manifest);

export function renderedRecoveryDeployment(
	manifests: Manifest[],
	role: "api" | "worker",
) {
	return deployment.parse(
		manifests.find(
			(entry) =>
				entry.kind === "Deployment" &&
				entry.metadata.name === `agent-infra-${role}`,
		),
	);
}

export function renderedRecoverySecretValue(
	manifests: Manifest[],
	name: string,
	key: string,
) {
	const secret = manifest
		.extend({ data: z.record(z.string(), z.string()) })
		.parse(
			manifests.find(
				(entry) => entry.kind === "Secret" && entry.metadata.name === name,
			),
		);
	return Buffer.from(z.string().parse(secret.data[key]), "base64");
}

const hash = (value: string) =>
	createHash("sha256").update(value).digest("hex");

export type StartupRecoveryRequest = {
	readonly body: string;
	readonly observedAt: string;
	sign(): Promise<string>;
};

export async function createStartupRecoveryFixture(
	rendered: string,
	manifests: Manifest[],
	podUids: readonly [string, string],
	policy: WorkloadResourceConfigurationV1,
	profiles: readonly WorkloadExecutionCapacityV1[],
	reserveBinding?: {
		imageDigest: string;
		templateId: string;
		driver: string;
		protocol: string;
	},
) {
	const [current] = profiles;
	if (!current) throw new Error("Missing fixture capacity");
	const repo = { id: 1316991471, full_name: "AgoraIO-Extensions/agent-infra" };
	const namespace = "agent-infra";
	const components = ["platform-api", "platform-worker"] as const;
	const deployed = {
		revision: 11,
		receiptSha256: "4".repeat(64),
		sourceSha: "5".repeat(40),
	};
	const bindings = [
		{
			resourceConfigurationHash: "6".repeat(64),
			sourceSha: "7".repeat(40),
			imageDigest: `sha256:${"8".repeat(64)}`,
			compute: "eci",
		},
		{
			resourceConfigurationHash: current.resourceConfigurationHash,
			sourceSha: deployed.sourceSha,
			imageDigest: current.imageDigest,
			compute: "eci",
		},
		...(reserveBinding
			? [
					{
						resourceConfigurationHash: current.resourceConfigurationHash,
						sourceSha: deployed.sourceSha,
						imageDigest: reserveBinding.imageDigest,
						compute: "eci",
					},
				]
			: []),
	];
	const basePlan = SessionRecoveryPlanV1Schema.parse({
		run: "101",
		attempt: "1",
		executorSha: "3".repeat(40),
		deploymentIdentity:
			"system:serviceaccount:agent-infra-deployer:production-deployer",
		clusterUid: randomUUID(),
		namespaceUid: randomUUID(),
		deployed,
		target: deployed,
		command: "deploy",
		bindings,
		approvalReasons: [],
	});
	const now = Date.now();
	const instant = (offset: number) => new Date(now + offset).toISOString();
	const deployments = components.map((component) => {
		const source = renderedRecoveryDeployment(
			manifests,
			component === "platform-api" ? "api" : "worker",
		);
		return {
			...source,
			metadata: {
				...source.metadata,
				namespace,
				uid: randomUUID(),
				resourceVersion: "1",
				labels: {
					...source.metadata.labels,
					"app.kubernetes.io/component": component,
				},
			},
		};
	});
	const replicaSets = deployments.map((deployment) => ({
		kind: "ReplicaSet",
		metadata: {
			...deployment.metadata,
			uid: randomUUID(),
			creationTimestamp: instant(-20_000),
			ownerReferences: [
				{ kind: "Deployment", uid: deployment.metadata.uid, controller: true },
			],
		},
		spec: { replicas: 1, template: deployment.spec.template },
	}));
	const pods = replicaSets.map((replicaSet, index) => ({
		kind: "Pod",
		status: {
			phase: "Running",
			containerStatuses: [
				{
					name: components[index],
					containerID: "containerd://original-container",
					restartCount: 0,
					state: { running: { startedAt: instant(-9_000) } },
				},
			],
		},
		spec: replicaSet.spec.template.spec,
		metadata: {
			...replicaSet.metadata,
			uid: podUids[index],
			generation: 1,
			creationTimestamp: instant(-10_000),
			ownerReferences: [
				{ kind: "ReplicaSet", uid: replicaSet.metadata.uid, controller: true },
			],
		},
	}));
	const adoption = {
		capabilityObservedThrough: instant(-30_000),
		replicaSets: replicaSets.map((row, index) => ({
			uid: row.metadata.uid,
			component: components[index]!,
		})),
	};
	const readbackModule: unknown = await import(
		new URL("../../../deploy/ack/session-compute-readback.ts", import.meta.url)
			.href
	);
	if (
		!readbackModule ||
		typeof readbackModule !== "object" ||
		!("readSessionRecoveryWriterReadbackV1" in readbackModule) ||
		typeof readbackModule.readSessionRecoveryWriterReadbackV1 !== "function" ||
		!("readSessionRecoveryRenderedWritersV1" in readbackModule) ||
		typeof readbackModule.readSessionRecoveryRenderedWritersV1 !== "function"
	)
		throw new Error("Missing deployment readback");
	const readWriter = async (plan: typeof basePlan) => {
		const planSha256 = hash(JSON.stringify(plan));
		const result: unknown =
			await readbackModule.readSessionRecoveryWriterReadbackV1({
				plan,
				planSha256,
				phase: "plan",
				adoption,
				target: manifests,
				atomicPeer: manifests,
				readDeployedRelease: async () => plan.deployed,
				kubectl: (args: string[]) => {
					if (args[3] === "--raw")
						return JSON.stringify({ gitVersion: "v1.36.1" });
					if (args[3] === "namespace")
						return JSON.stringify({
							metadata: {
								name: args[4],
								uid:
									args[4] === namespace ? plan.namespaceUid : plan.clusterUid,
							},
						});
					if (args[3] === "secret") {
						const secret = manifests.find(
							(entry) =>
								entry.kind === "Secret" && entry.metadata.name === args[4],
						);
						if (!secret) throw new Error("Fixture Secret unavailable");
						return JSON.stringify({
							...secret,
							metadata: {
								...secret.metadata,
								uid: secret.metadata.name,
								resourceVersion: "1",
								creationTimestamp: instant(-40_000),
							},
						});
					}
					return JSON.stringify({
						items: [...deployments, ...replicaSets, ...pods],
					});
				},
			});
		return {
			planSha256,
			...z
				.object({
					writerReadback: SessionRecoveryWriterReadbackV1Schema,
					artifactName: z.string(),
				})
				.parse(result),
		};
	};
	const { writerReadback } = await readWriter(basePlan);
	const workerImage = z
		.string()
		.parse(
			renderedRecoveryDeployment(
				manifests,
				"worker",
			).spec.template.spec.containers.find(
				({ name }) => name === "platform-worker",
			)?.image,
		);
	const configurations: unknown =
		readbackModule.readSessionRecoveryRenderedWritersV1(
			rendered,
			{
				source: { sha: deployed.sourceSha },
				manifests: {
					"platform-amd64": {
						images: { platformWorker: { digest: workerImage.split("@")[1] } },
					},
					"templates-amd64": {
						images: { codex: { digest: current.imageDigest } },
					},
				},
			},
			basePlan.bindings,
			{
				...policy,
				profiles,
				templateModelBindings: reserveBinding ? [reserveBinding] : [],
			},
		);
	const installation = JSON.stringify(
		SessionRecoveryInstallationMaterialV1Schema.parse({
			schemaVersion: 1,
			deploymentIdentity: basePlan.deploymentIdentity,
			clusterUid: basePlan.clusterUid,
			namespaceUid: basePlan.namespaceUid,
			deployed: basePlan.deployed,
			historyComplete: true,
			history: basePlan.bindings.map((entry) => ({
				...entry,
				releaseReceiptSha256: deployed.receiptSha256,
				capacityEvidenceSha256: "9".repeat(64),
				templateAdoptionSha256: "a".repeat(64),
			})),
			scopes: [
				{
					target: basePlan.target,
					command: basePlan.command,
					bindings: basePlan.bindings,
					approvalReasons: basePlan.approvalReasons,
					writers: {
						adoption,
						configurations,
						target: writerReadback.target,
						atomicPeer: writerReadback.atomicPeer,
					},
				},
			],
		}),
	);
	const key = await generateKeyPair("RS256");
	const kid = "controlled-startup-proof";
	const publicKey = { ...(await exportJWK(key.publicKey)), kid, alg: "RS256" };

	function nativeEvidence(
		plan: typeof basePlan,
		startedAt: string,
		bodySha256: string,
		writer: Awaited<ReturnType<typeof readWriter>>,
	) {
		const runId = Number(plan.run);
		const jobId = runId * 10 + 1;
		const artifacts = [
			{
				id: jobId + 1,
				name: sessionRecoveryArtifactNameV1(
					"query",
					plan.attempt,
					writer.planSha256,
				),
				digest: `sha256:${bodySha256}`,
				created_at: new Date().toISOString(),
			},
			{
				id: jobId + 2,
				name: writer.artifactName,
				digest: `sha256:${hash(JSON.stringify(writer.writerReadback))}`,
				created_at: writer.writerReadback.observedAt,
			},
		].map((artifact) => ({
			...artifact,
			expired: false,
			workflow_run: {
				id: runId,
				repository_id: repo.id,
				head_repository_id: repo.id,
				head_branch: "main",
				head_sha: plan.executorSha,
			},
		}));
		return {
			run: {
				id: runId,
				run_attempt: 1,
				head_sha: plan.executorSha,
				path: ".github/workflows/deploy-production.yml",
				head_branch: "main",
				workflow_id: 430114487,
				status: "in_progress",
				event: "workflow_dispatch",
				display_title: "workflow_dispatch | deploy-production | deploy",
				repository: repo,
				head_repository: repo,
			},
			jobs: {
				total_count: 1,
				jobs: [
					{
						id: jobId,
						name: "Plan",
						status: "in_progress",
						conclusion: null,
						run_id: runId,
						run_attempt: 1,
						head_sha: plan.executorSha,
						started_at: startedAt,
						completed_at: null,
						steps: [],
					},
				],
			},
			artifacts: { total_count: artifacts.length, artifacts },
			jobId,
		};
	}

	const registered = new Map<string, ReturnType<typeof nativeEvidence>>();
	let nextRun = Number(basePlan.run);
	async function createRequest(): Promise<StartupRecoveryRequest> {
		// The workflow registers exactly one query per Plan. Each fresh read
		// is a separate controlled run over the same installed scope.
		const plan = { ...basePlan, run: String(nextRun++) };
		const startedAt = new Date().toISOString();
		const writer = await readWriter(plan);
		const body = JSON.stringify(
			SessionRecoveryRequestV1Schema.parse({
				schemaVersion: 1,
				phase: "plan",
				plan,
				planSha256: writer.planSha256,
				writerReadback: writer.writerReadback,
			}),
		);
		const bodySha256 = hash(body);
		const native = nativeEvidence(plan, startedAt, bodySha256, writer);
		registered.set(plan.run, native);
		return {
			body,
			observedAt: writer.writerReadback.observedAt,
			sign: () =>
				new SignJWT({
					repository: repo.full_name,
					repository_id: String(repo.id),
					repository_owner_id: "110235789",
					environment: "production",
					ref: "refs/heads/main",
					ref_type: "branch",
					event_name: "workflow_dispatch",
					runner_environment: "self-hosted",
					sha: plan.executorSha,
					workflow_ref: `${repo.full_name}/.github/workflows/deploy-production.yml@refs/heads/main`,
					workflow_sha: plan.executorSha,
					run_id: plan.run,
					run_attempt: plan.attempt,
					check_run_id: String(native.jobId),
					sub: "repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:production",
				})
					.setProtectedHeader({ alg: "RS256", kid })
					.setIssuer("https://token.actions.githubusercontent.com")
					.setAudience(sessionComputeRecoveryAudienceV1(bodySha256))
					.setIssuedAt()
					.setNotBefore("0s")
					.setExpirationTime("60s")
					.sign(key.privateKey),
		};
	}
	const network = globalThis.fetch;
	const fetchEvidence: typeof fetch = async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.origin === "https://token.actions.githubusercontent.com")
			return Response.json({ keys: [publicKey] });
		if (url.origin !== "https://api.github.com") return network(input, init);
		const path = url.pathname.match(
			/\/actions\/runs\/(\d+)(\/attempts\/1(?:\/jobs)?|\/artifacts)$/u,
		);
		const native = path?.[1] && registered.get(path[1]);
		if (native) {
			switch (path?.[2]) {
				case "/attempts/1":
					return Response.json(native.run);
				case "/attempts/1/jobs":
					return Response.json(native.jobs);
				case "/artifacts":
					return Response.json(native.artifacts);
			}
		}
		return new Response(null, { status: 404 });
	};
	return { installation, createRequest, fetchEvidence };
}
