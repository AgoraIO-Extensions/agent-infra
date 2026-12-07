import { createHash, randomUUID } from "node:crypto";
import {
	SessionRecoveryPlanV1Schema,
	SessionRecoveryRequestV1Schema,
	SessionRecoveryWriterReadbackV1Schema,
	sessionComputeRecoveryAudienceV1,
	sessionRecoveryArtifactNameV1,
	sessionRecoveryWriterArtifactNameV1,
} from "@agent-infra/contracts/pilot";
import {
	resolveNewSessionCapacityV1,
	sessionRecoveryEffectiveConfigurationSha256V1,
	type WorkloadExecutionCapacityV1,
	type WorkloadResourceConfigurationV1,
	workloadResourceConfigurationHashV1,
} from "@agent-infra/platform-core";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";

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

export async function createStartupRecoveryFixture(
	manifests: Manifest[],
	podUids: readonly [string, string],
	policy: WorkloadResourceConfigurationV1,
	profiles: readonly WorkloadExecutionCapacityV1[],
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
	];
	const plan = SessionRecoveryPlanV1Schema.parse({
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
	const planSha256 = hash(JSON.stringify(plan));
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
		status: { phase: "Running" },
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
		typeof readbackModule.readSessionRecoveryWriterReadbackV1 !== "function"
	)
		throw new Error("Missing deployment readback");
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
							uid: args[4] === namespace ? plan.namespaceUid : plan.clusterUid,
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
	const { writerReadback } = z
		.object({ writerReadback: SessionRecoveryWriterReadbackV1Schema })
		.parse(result);
	const admitted = plan.bindings.filter(
		(binding) =>
			resolveNewSessionCapacityV1(
				{ policy, executionCapacityProfiles: profiles },
				binding.imageDigest,
				undefined,
				[],
			)?.resourceConfigurationHash === binding.resourceConfigurationHash,
	);
	const configurations = writerReadback.target.map((configuration) => ({
		...configuration,
		admissions: configuration.component === "platform-worker" ? admitted : [],
		possibleAdmissions:
			configuration.component === "platform-worker" ? admitted : [],
		processConfigurationSha256: sessionRecoveryEffectiveConfigurationSha256V1(
			configuration.component === "platform-api"
				? { component: "platform-api", reserveSha256: null }
				: {
						component: "platform-worker",
						reserveSha256: null,
						selectedResourceHash: workloadResourceConfigurationHashV1(policy),
						agentCompute: "eci",
						profiles,
						templateBindings: [],
					},
		),
	}));
	const installation = JSON.stringify({
		schemaVersion: 1,
		deploymentIdentity: plan.deploymentIdentity,
		clusterUid: plan.clusterUid,
		namespaceUid: plan.namespaceUid,
		deployed: plan.deployed,
		historyComplete: true,
		history: plan.bindings.map((entry) => ({
			...entry,
			releaseReceiptSha256: deployed.receiptSha256,
			capacityEvidenceSha256: "9".repeat(64),
			templateAdoptionSha256: "a".repeat(64),
		})),
		scopes: [
			{
				target: plan.target,
				command: plan.command,
				bindings: plan.bindings,
				approvalReasons: plan.approvalReasons,
				writers: {
					adoption,
					configurations,
					target: writerReadback.target,
					atomicPeer: writerReadback.atomicPeer,
				},
			},
		],
	});
	const body = JSON.stringify(
		SessionRecoveryRequestV1Schema.parse({
			schemaVersion: 1,
			phase: "plan",
			plan,
			planSha256,
			writerReadback,
		}),
	);
	const key = await generateKeyPair("RS256");
	const kid = "controlled-startup-proof";
	const publicKey = { ...(await exportJWK(key.publicKey)), kid, alg: "RS256" };
	const token = await new SignJWT({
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
		check_run_id: "211",
		sub: "repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:production",
	})
		.setProtectedHeader({ alg: "RS256", kid })
		.setIssuer("https://token.actions.githubusercontent.com")
		.setAudience(sessionComputeRecoveryAudienceV1(hash(body)))
		.setIssuedAt()
		.setNotBefore("0s")
		.setExpirationTime("60s")
		.sign(key.privateKey);
	const native = {
		run: {
			id: 101,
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
					id: 211,
					name: "Plan",
					status: "in_progress",
					conclusion: null,
					run_id: 101,
					run_attempt: 1,
					head_sha: plan.executorSha,
					started_at: instant(-60_000),
					completed_at: null,
					steps: [],
				},
			],
		},
		artifacts: {
			total_count: 2,
			artifacts: [
				{
					id: 201,
					name: sessionRecoveryArtifactNameV1(
						"query",
						plan.attempt,
						planSha256,
					),
					digest: `sha256:${hash(body)}`,
					created_at: instant(-30_000),
				},
				{
					id: 202,
					name: sessionRecoveryWriterArtifactNameV1(
						"plan",
						plan.attempt,
						planSha256,
						hash(JSON.stringify(writerReadback)),
					),
					digest: `sha256:${hash(JSON.stringify(writerReadback))}`,
					created_at: writerReadback.observedAt,
				},
			].map((artifact) => ({
				...artifact,
				expired: false,
				workflow_run: {
					id: 101,
					repository_id: repo.id,
					head_repository_id: repo.id,
					head_branch: "main",
					head_sha: plan.executorSha,
				},
			})),
		},
	};
	const network = globalThis.fetch;
	const fetchEvidence: typeof fetch = async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.origin === "https://token.actions.githubusercontent.com")
			return Response.json({ keys: [publicKey] });
		if (url.origin !== "https://api.github.com") return network(input, init);
		if (url.pathname.endsWith("/attempts/1")) return Response.json(native.run);
		if (url.pathname.endsWith("/jobs")) return Response.json(native.jobs);
		if (url.pathname.endsWith("/artifacts"))
			return Response.json(native.artifacts);
		return new Response(null, { status: 404 });
	};
	return { installation, body, token, fetchEvidence };
}
