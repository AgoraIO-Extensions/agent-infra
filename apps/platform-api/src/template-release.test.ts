import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { TemplatePublicationStatusV1Schema } from "@agent-infra/contracts/pilot";
import {
	adoptTemplateValidationV2,
	createFakeModelCatalogAdapterV1,
} from "@agent-infra/model-catalog";
import {
	createAgentManagementV1,
	createTemplatePublicationServiceTransportV1,
	type WorkloadReconciliationStateV1,
} from "@agent-infra/platform-core";
import {
	createPostgresOutboxStore,
	migratePlatformDatabase,
	openPostgresWorkloadStateReaderV1,
	PostgresAgentConfigurationQueryV1,
	PostgresAgentManagementTransactionV1,
	PostgresTemplatePublicationsV1,
} from "@agent-infra/platform-store";
import { serve } from "@hono/node-server";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { catalogFixture } from "../../../packages/model-catalog/src/catalog.fixture.js";
import { agentConfigurationConformanceRecordV1 } from "../../../packages/platform-core/src/agent-configuration.conformance.ts";
import {
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "../../../packages/platform-store/src/postgres-test.ts";
import { createProductionConversationRuntimeResolverV2 } from "../../platform-worker/src/conversation-deployment.js";
import {
	fakeKubernetesApi,
	workloadRegistryFixture,
	workloadTestPolicy,
} from "../../platform-worker/src/kubernetes.fixture.js";
import {
	confirmInstalledAgentCandidateV1,
	readInstalledWorkerTemplateReleaseV1,
	recoverWorkerTemplateReleasesV1,
	workerTemplateBindingsForAgentV1,
} from "../../platform-worker/src/single-agent-template-binding.js";
import { workloadResourceNameV1 } from "../../platform-worker/src/workload-resource-name.js";
import { workloadResourceConfigurationHashV1 } from "../../platform-worker/src/workload-runtime.js";
import {
	createPlatformWorkloadWorkerV1,
	type PlatformWorkloadWorkerOptionsV1,
} from "../../platform-worker/src/workload-worker.js";
import {
	createDeploymentAdmissionsV1,
	readTemplateReadiness,
} from "./deployment-admissions.js";
import type { IdentityContext } from "./http/identity.js";
import type { AutomaticTemplatePublicationInputV1 } from "./template-publication.js";
import {
	createProductionSingleAgentTemplateReleaseAppV1,
	type ProductionSingleAgentTemplateReleaseInputV1,
} from "./template-release.js";

interface DatabaseReader {
	begin<T>(
		body: (transaction: Pick<DatabaseReader, "unsafe">) => Promise<T>,
	): Promise<T>;
	unsafe(
		query: string,
		parameters?: readonly unknown[],
	): Promise<Record<string, unknown>[]>;
	end(): Promise<void>;
}
const connectDatabase = createRequire(
	import.meta.resolve("@agent-infra/platform-store"),
)("postgres") as (url: string, options: { max: number }) => DatabaseReader;
const digest = (value: string) =>
	`sha256:${createHash("sha256").update(value).digest("hex")}`;
const config = JSON.stringify({
	os: "linux",
	architecture: "amd64",
	config: {
		Entrypoint: ["node"],
		Cmd: ["host.mjs"],
		WorkingDir: "/workspace",
		User: "10001",
		Env: [],
		Labels: {
			"io.agora.agent.runtime.manifest": JSON.stringify({
				schemaVersion: 1,
				interactionMode: "platform-adapter",
				protocol: "acp",
				service: { port: 8080 },
				health: { path: "/healthz" },
				capabilities: { modelSelection: true, connection: true },
			}),
		},
	},
});
const configDigest = digest(config);
const manifest = JSON.stringify({
	schemaVersion: 2,
	mediaType: "application/vnd.oci.image.manifest.v1+json",
	config: {
		mediaType: "application/vnd.oci.image.config.v1+json",
		digest: configDigest,
		size: Buffer.byteLength(config),
	},
	layers: [],
});
const catalogManifest = JSON.stringify({
	...JSON.parse(manifest),
	annotations: { "org.opencontainers.image.version": "catalog" },
});
const original = {
	...structuredClone(agentConfigurationConformanceRecordV1),
	source: {
		...structuredClone(agentConfigurationConformanceRecordV1.source),
		imageDigest: digest(catalogManifest),
	},
	secrets: [
		{
			name: "BOT_TOKEN",
			secretId: "existing_bot_secret",
			version: 4,
			isSet: true as const,
		},
	],
	channels: [
		{ kind: "wecom_bot" as const, bindingReference: "existing_binding" },
	],
};
const target = {
	schemaVersion: 1 as const,
	releaseId: "release_01",
	agentId: original.agentId,
	templateId: "template_01",
	expectedConfigurationRevision: 7,
	expectedImageDigest: original.source.imageDigest,
	targetImageDigest: digest(manifest),
};
const administrator: IdentityContext = {
	schemaVersion: 1,
	userId: "administrator",
	displayName: "Test operator",
	accountStatus: "active",
	organizationIds: [],
	roles: ["system_admin"],
	authorizationRevision: "identity_1",
};
let actor:
	| (Omit<IdentityContext, "accountStatus"> & {
			accountStatus: "active" | "disabled";
	  })
	| null = administrator;
let operators: readonly string[] = [administrator.userId];
let bindingTarget = target;
let releaseExpiresAt: string | undefined;
let registryHook: () => Promise<void> = async () => {};
let registryMode: "normal" | "unavailable" | "wrong_manifest" | "denied" =
	"normal";
let db: DatabaseReader;
let testDatabase: PostgresTestDatabase;
let input: ProductionSingleAgentTemplateReleaseInputV1;
let running: ReturnType<typeof createProductionSingleAgentTemplateReleaseAppV1>;
let server: ReturnType<typeof serve>;
let origin: string;
const seenRequests: Request[] = [];
async function start(
	override: Partial<ProductionSingleAgentTemplateReleaseInputV1> = {},
) {
	running = createProductionSingleAgentTemplateReleaseAppV1({
		...input,
		...override,
	});
	server = serve({ fetch: running.app.fetch, hostname: "127.0.0.1", port: 0 });
	await new Promise<void>((resolve) => server.once("listening", resolve));
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function stop() {
	await new Promise<void>((resolve, reject) =>
		server.close((error) => (error ? reject(error) : resolve())),
	);
	await running.close();
}
async function apply(
	body: unknown = { schemaVersion: 1 },
	key = "release_key",
	path = `/internal/ops/standard-template-releases/${target.releaseId}/apply`,
) {
	return fetch(`${origin}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", "Idempotency-Key": key },
		body: JSON.stringify(body),
	});
}
async function snapshot() {
	const [agent] = await db.unsafe(
		"select current_configuration_revision, authorization_revision from platform.agents where id=$1",
		[original.agentId],
	);
	const revisions = await db.unsafe(
		"select configuration from platform.agent_configuration_revisions order by revision",
	);
	const outbox = await db.unsafe(
		"select operation,payload from platform.outbox_items",
	);
	const audit = await db.unsafe(
		"select actor_id,action,details from platform.audit_events",
	);
	const keys = await db.unsafe(
		"select actor_id,request_digest,result from platform.idempotency_records",
	);
	const owners = await db.unsafe(
		"select owner_id from platform.agent_owners order by owner_id",
	);
	return { agent, revisions, outbox, audit, keys, owners };
}

const automaticPublicationId = "automatic-release-01";
let automaticExpiresAt = "";
let automaticApprover: IdentityContext | null;
let automaticTemplate: (typeof input.templates)[number];
let automaticValidationRef = "";
function automaticInput() {
	return {
		loadBinding: async () => ({
			schemaVersion: 1 as const,
			publicationId: automaticPublicationId,
			deploymentRef: "deployment-test",
			catalogRevision: "catalog-2",
			templateId: target.templateId,
			targetImageDigest: target.targetImageDigest,
			validationRef: automaticValidationRef,
			servicePrincipalRef: "template-publisher",
			authorizationRevision: "permit-1",
			expiresAt: automaticExpiresAt,
			expectedPreviousPublicationId: null,
			operatorIds: [...operators],
		}),
		resolveAdministrator: async () => automaticApprover,
		isServiceCurrent: async () => true,
		resolveService: async (request: Request) => {
			if (request.headers.get("x-test-publication-service") !== "valid")
				return null;
			const operation = new URL(request.url).pathname.split("/").at(-1);
			return {
				schemaVersion: 1 as const,
				principalRef: "template-publisher",
				deploymentRef: "deployment-test",
				publicationId: automaticPublicationId,
				issuer: "test-issuer",
				keyVersion: "test-key-1",
				audience: "platform.template-publication.v1" as const,
				purpose: (operation === "worker-ready"
					? "ready"
					: operation === "activate-automatic"
						? "activate"
						: operation === "run-automatic"
							? "run"
							: "read") as "ready" | "activate" | "run" | "read",
				requestRef: `request-${Date.now()}`,
				issuedAt: new Date().toISOString(),
				expiresAt: new Date(Date.now() + 30_000).toISOString(),
			};
		},
	};
}
function automaticApp() {
	return createProductionSingleAgentTemplateReleaseAppV1({
		...input,
		templates: input.templates.map(
			() => automaticTemplate as NonNullable<typeof automaticTemplate>,
		),
		...{
			automaticPublication:
				automaticInput() as AutomaticTemplatePublicationInputV1,
		},
	});
}
function automaticRequest(
	app: ReturnType<typeof automaticApp>,
	command: string,
	body: unknown = { schemaVersion: 1 },
): Promise<Response> {
	return Promise.resolve(
		app.app.request(
			`/internal/ops/standard-template-releases/${automaticPublicationId}/${command}`,
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					"Idempotency-Key": `auto-${command}`,
					"x-test-publication-service": "valid",
				},
				body: JSON.stringify(body),
			},
		),
	);
}

// Controlled identity and Registry transport qualify production assembly behavior, not real account acceptance.
async function scopedDeployment(release = target) {
	const template = {
		...automaticTemplate,
		templateId: release.templateId,
		modelBinding: {
			...automaticTemplate.modelBinding!,
			templateId: release.templateId,
		},
	};
	const originalRecord = (await automaticTemplate.loadValidation!(
		AbortSignal.timeout(5000),
	)) as ReturnType<typeof adoptTemplateValidationV2>;
	const candidateRecord = adoptTemplateValidationV2({
		candidate: { ...originalRecord.candidate, templateId: release.templateId },
		context: template.validationContext!,
		adoptedAt: originalRecord.adoption.adoptedAt,
		candidateFileSha256: originalRecord.adoption.provenance.candidateFileSha256,
		preflightFileSha256: originalRecord.adoption.provenance.preflightFileSha256,
	});
	template.loadValidation = async () => candidateRecord;
	const current = {
		...template,
		imageReference: input.imageRepository + "@" + release.expectedImageDigest,
		imageDigest: release.expectedImageDigest,
		modelBinding: {
			...template.modelBinding,
			imageDigest: release.expectedImageDigest,
		},
	};
	const context = template.validationContext!;
	const catalogRecord = adoptTemplateValidationV2({
		candidate: {
			...candidateRecord.candidate,
			imageDigest: release.expectedImageDigest,
		},
		context,
		adoptedAt: originalRecord.adoption.adoptedAt,
		candidateFileSha256: "d".repeat(64),
		preflightFileSha256: "e".repeat(64),
	});
	current.loadValidation = async () => catalogRecord;
	const catalogReadiness = await readTemplateReadiness(current);
	const candidateReadiness = await readTemplateReadiness(template);
	if (
		catalogReadiness.state !== "ready" ||
		!catalogReadiness.revision ||
		candidateReadiness.state !== "ready" ||
		!candidateReadiness.revision
	)
		throw new Error("expected two adopted synthetic role inputs");

	const workerKey = {
		issuer: "test-installation",
		keyVersion: "one",
		principalRef: "template-worker",
		deploymentRef: context.installationId,
		publicationId: release.releaseId,
		key: randomBytes(32),
	};
	const approval = {
		workerAuthentication: { currentKey: async () => workerKey },
		sourceCommit: automaticTemplate.validationContext!.sourceCommit,
		configurationRevision: automaticTemplate.configurationRevision!,
		modelId: "synthetic-model",
		loadValidation: template.loadValidation,
	};
	return {
		...input,
		target: release,
		templates: [current],
		templateUpgrade: undefined,
		candidate: approval,
		runtimeImagePublication: {
			platform: "linux/amd64",
			publication: {
				indexDigest: digest("index"),
				platformDigests: {
					"linux/amd64": release.targetImageDigest,
					"linux/arm64": digest("arm64"),
				},
			},
		},
		loadReleaseBinding: async () => ({
			...(await input.loadReleaseBinding()),
			target: release,
			candidate: {
				catalogPublication: null,
				catalogReadinessRevision: catalogReadiness.revision,
				adoptedReadinessRevision: candidateReadiness.revision,
				validationContext: automaticTemplate.validationContext!,
				configurationRevision: approval.configurationRevision,
				modelId: approval.modelId,
			},
		}),
	} satisfies ProductionSingleAgentTemplateReleaseInputV1;
}

async function confirmFixtureWorker(
	deployment: Awaited<ReturnType<typeof scopedDeployment>>,
) {
	const app = createProductionSingleAgentTemplateReleaseAppV1(deployment);
	try {
		const transport = createTemplatePublicationServiceTransportV1({
			currentKey: deployment.candidate.workerAuthentication.currentKey,
			fetch: async (req) => app.app.fetch(req as Request),
		});
		const validation = await deployment.candidate.loadValidation(
			AbortSignal.timeout(5000),
		);
		const response = await transport.request(
			new Request(
				"https://internal.test/internal/ops/standard-template-releases/" +
					deployment.target.releaseId +
					"/agent-worker-ready",
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						schemaVersion: 1,
						ready: true,
						imageRepository: input.imageRepository,
						catalogBinding: deployment.templates[0]?.modelBinding,
						catalogValidation: await deployment.templates[0]!.loadValidation!(
							AbortSignal.timeout(5000),
						),
						target: deployment.target,
						validation,
					}),
				},
			),
		);
		expect(response.status).toBe(204);
	} finally {
		await app.close();
	}
}

async function scopedRequest(
	deployment: ProductionSingleAgentTemplateReleaseInputV1,
	action = "apply",
) {
	const scoped = createProductionSingleAgentTemplateReleaseAppV1(deployment);
	try {
		return await scoped.app.request(
			"http://localhost/internal/ops/standard-template-releases/release_01/" +
				action,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"Idempotency-Key": "scoped-release",
				},
				body: JSON.stringify({ schemaVersion: 1 }),
			},
		);
	} finally {
		await scoped.close();
	}
}

describe("production single-Agent template release over real HTTP and PostgreSQL", () => {
	beforeAll(async () => {
		testDatabase = await startPostgresTestDatabase("template-release-536");
		await migratePlatformDatabase({ databaseUrl: testDatabase.databaseUrl });
		db = connectDatabase(testDatabase.databaseUrl, { max: 2 });
		input = {
			databaseUrl: testDatabase.databaseUrl,
			imageRepository: "registry.example.test/agents/codex",
			identity: {
				async resolve(request) {
					seenRequests.push(request);
					return actor;
				},
				async hydrateUsers() {
					return [];
				},
			},
			target,
			loadReleaseBinding: async () => ({
				schemaVersion: 1,
				revision: "deployment_1",
				target: bindingTarget,
				operatorIds: [...operators],
				...(releaseExpiresAt === undefined
					? {}
					: { expiresAt: releaseExpiresAt }),
			}),
			templateUpgrade: {
				releaseId: target.releaseId,
				templateId: target.templateId,
				expectedImageDigest: target.expectedImageDigest,
				targetImageDigest: target.targetImageDigest,
				loadReleaseBinding: async () => ({
					schemaVersion: 2,
					revision: "deployment_1",
					releaseId: target.releaseId,
					templateId: target.templateId,
					expectedImageDigest: target.expectedImageDigest,
					targetImageDigest: target.targetImageDigest,
					operatorIds: [...operators],
				}),
			},
			loadAuthorityContext: async () => ({
				schemaVersion: 1,
				users: [],
				organizationIds: [],
			}),
			registry: {
				endpoint: "https://registry.example.test",
				imageReferencePrefix: "registry.example.test/agents",
				admissionPolicyRef: "policy_1",
				fetch: async (request) => {
					await registryHook();
					if (registryMode === "unavailable")
						throw new Error("synthetic registry unavailable");
					const url = new URL(
						request instanceof Request ? request.url : request.toString(),
					);
					if (
						decodeURIComponent(url.pathname) ===
						`/v2/codex/manifests/${target.expectedImageDigest}`
					)
						return new Response(catalogManifest, {
							headers: {
								"content-type": "application/vnd.oci.image.manifest.v1+json",
								"docker-content-digest": target.expectedImageDigest,
							},
						});
					if (
						decodeURIComponent(url.pathname) ===
						`/v2/codex/manifests/${target.targetImageDigest}`
					)
						return new Response(
							registryMode === "wrong_manifest" ? "{}" : manifest,
							{
								headers: {
									"content-type": "application/vnd.oci.image.manifest.v1+json",
									"docker-content-digest": target.targetImageDigest,
								},
							},
						);
					if (
						decodeURIComponent(url.pathname) ===
						`/v2/codex/blobs/${configDigest}`
					)
						return new Response(config, {
							headers: {
								"content-type": "application/vnd.oci.image.config.v1+json",
							},
						});
					return new Response(null, { status: 404 });
				},
				policy: {
					authorize: async () =>
						registryMode === "denied"
							? ({ status: "rejected", reason: "policy_denied" } as never)
							: {
									status: "admitted",
									decisionRef: "decision_1",
									evaluatedAt: "2026-09-15T00:00:00Z",
								},
				},
			},
			templates: [
				{
					allowedEnvironmentKeys: ["LOG_LEVEL"],
					allowedSecretKeys: ["BOT_TOKEN", "MODEL_API_KEY"],
					platformManagedKeys: ["MODEL_API_KEY"],
					connectionEnabled: true,
					templateId: target.templateId,
					imageDigest: target.targetImageDigest,
					imageReference: `registry.example.test/agents/codex@${target.targetImageDigest}`,
				},
			],
			modelCatalog: {
				revision: "catalog_1",
				load: async () => {
					throw new Error("Publication must not resolve models");
				},
			},
			channelPolicy: { revision: "channels_1", bindings: [] },
		};
		await start();
	}, 60_000);
	beforeEach(async () => {
		actor = administrator;
		automaticApprover = administrator;
		automaticExpiresAt = new Date(Date.now() + 600_000).toISOString();
		const context = {
			sourceCommit: "a".repeat(40),
			clusterUid: "cluster-test",
			namespace: "agent-infra",
			namespaceUid: "namespace-test",
			installationId: "deployment-test",
		};
		const now = Date.now();
		const adopted = adoptTemplateValidationV2({
			candidate: {
				schemaVersion: 1,
				templateId: target.templateId,
				sourceCommit: context.sourceCommit,
				imageDigest: target.targetImageDigest,
				driver: "codex",
				configurationRevision: "catalog-2",
				status: "passed",
				evidenceKind: "real-runtime-model",
				executionId: "synthetic-validation-execution",
				modelId: "synthetic-model",
				validatedAt: now - 1_000,
				validUntil: now + 600_000,
			},
			context,
			adoptedAt: now,
			candidateFileSha256: "b".repeat(64),
			preflightFileSha256: "c".repeat(64),
		});
		const baseTemplate = input.templates.find(
			(template) => template.templateId === target.templateId,
		);
		if (!baseTemplate) throw new Error("standard fixture expected");
		automaticTemplate = {
			...baseTemplate,
			configurationRevision: "catalog-2",
			modelBinding: {
				templateId: target.templateId,
				imageDigest: target.targetImageDigest,
				driver: "codex",
				protocol: "openai-responses-v1",
			},
			validationContext: context,
			loadValidation: async () => adopted,
		};
		const readiness = await readTemplateReadiness(automaticTemplate);
		if (readiness.state !== "ready" || !readiness.revision)
			throw new Error("synthetic adoption fixture invalid");
		automaticValidationRef = readiness.revision;

		await db.unsafe("truncate platform.template_publications cascade");
		operators = [administrator.userId];
		bindingTarget = target;
		releaseExpiresAt = undefined;
		registryHook = async () => {};
		registryMode = "normal";
		seenRequests.length = 0;
		await db.unsafe(
			"truncate platform.audit_events,platform.outbox_items,platform.idempotency_records,platform.conversations,platform.agent_management_history,platform.agent_availability,platform.agent_owners,platform.agent_configuration_revisions,platform.agent_applications,platform.agents cascade",
		);
		await db.unsafe(
			"insert into platform.agents(id,current_configuration_revision,authorization_revision,created_at) values($1,7,'authorization_9',now())",
			[original.agentId],
		);
		await db.unsafe(
			"insert into platform.agent_applications(id,agent_id,applicant_id,name,description,status,trace_id,request_id,submitted_at,management_revision,approval_revision,service_availability,desired_state,workload_revision,fence) values('application_01',$1,'owner_01','Agent','Synthetic publication test','available','trace_seed','request_seed',now(),11,1,'ready','running',1,1)",
			[original.agentId],
		);
		await db.unsafe(
			"insert into platform.agent_configuration_revisions(agent_id,revision,source_reference,created_at,configuration) values($1,7,$2,now(),$3::text::jsonb)",
			[original.agentId, target.templateId, JSON.stringify(original)],
		);
		await db.unsafe(
			"insert into platform.agent_owners(agent_id,owner_id,created_at) values($1,'owner_01',now())",
			[original.agentId],
		);
	});
	afterAll(async () => {
		if (server) await stop();
		await db?.end();
		await testDatabase?.stop();
	});
	it("registers, reads and revokes one protected Agent release without activating a catalog publication", async () => {
		const deployment = await scopedDeployment();
		const before = await snapshot();
		actor = { ...administrator, userId: "other-admin" };
		expect((await scopedRequest(deployment, "register")).status).toBe(404);
		actor = administrator;
		expect((await scopedRequest(deployment, "registration")).status).toBe(404);
		expect((await scopedRequest(deployment)).status).toBe(404);
		for (const action of ["register", "register", "registration"]) {
			const response = await scopedRequest(deployment, action);
			expect(response.status).toBe(action === "registration" ? 200 : 202);
			expect(await response.json()).toMatchObject({
				releaseId: target.releaseId,
				agentId: target.agentId,
				state: "registered",
				operatorId: administrator.userId,
				templateId: target.templateId,
				expectedConfigurationRevision: target.expectedConfigurationRevision,
				expectedImageDigest: target.expectedImageDigest,
				targetImageDigest: target.targetImageDigest,
				installation:
					deployment.templates[0]?.validationContext?.installationId,
			});
		}
		expect(
			await db.unsafe(
				"select count(*)::int as count from platform.template_publication_catalog",
			),
		).toEqual([{ count: 0 }]);
		expect(
			(await scopedRequest(deployment, "revoke-registration")).status,
		).toBe(202);
		expect(
			(await scopedRequest(deployment, "revoke-registration")).status,
		).toBe(202);
		const read = await scopedRequest(deployment, "registration");
		expect(await read.json()).toMatchObject({ state: "revoked" });
		expect((await scopedRequest(deployment, "register")).status).toBe(409);
		expect((await scopedRequest(deployment)).status).toBe(404);
		expect((await scopedRequest(input)).status).toBe(404);
		const after = await snapshot();
		expect({ ...after, audit: before.audit }).toEqual(before);
		expect(after.audit.map((row) => [row.action, row.actor_id]).sort()).toEqual(
			[
				["standard_template.agent_release.registered", administrator.userId],
				["standard_template.agent_release.revoked", administrator.userId],
			],
		);
	});
	it("rechecks the current administrator after waiting for the Agent registration lock", async () => {
		const deployment = await scopedDeployment();
		const before = await snapshot();
		let pending: Promise<Response> | undefined;
		try {
			await db.begin(async (tx) => {
				const [row] = await tx.unsafe(
					"select pg_backend_pid() as pid from platform.agents where id=$1 for update",
					[target.agentId],
				);
				if (typeof row?.pid !== "number") throw new Error("missing lock owner");
				pending = scopedRequest(deployment, "register");
				await vi.waitFor(
					async () => {
						const blocked = await db.unsafe(
							"select 1 from pg_stat_activity where $1::int=any(pg_blocking_pids(pid))",
							[row.pid],
						);
						expect(blocked.length).toBeGreaterThan(0);
					},
					{ timeout: 5000, interval: 25 },
				);
				actor = { ...administrator, roles: ["employee"] };
			});
			expect((await pending)?.status).toBe(404);
		} finally {
			await pending;
			actor = administrator;
		}
		expect((await scopedRequest(deployment, "registration")).status).toBe(404);
		expect(await snapshot()).toEqual(before);
	});
	it.each(["registered", "revoked"] as const)(
		"updates a scoped Agent on the next catalog publication with the old registration %s",
		verifyScopedCatalogReplacement,
	);
	async function verifyScopedCatalogReplacement(
		registration: "registered" | "revoked",
	) {
		const deployedTarget = { ...target, templateId: "codex" };
		const deployment = await scopedDeployment(deployedTarget);
		await db.unsafe(
			"update platform.agent_configuration_revisions set configuration=jsonb_set(configuration,'{source,templateId}',to_jsonb($1::text)),source_reference=$1 where agent_id=$2 and revision=$3",
			[
				deployedTarget.templateId,
				deployedTarget.agentId,
				deployedTarget.expectedConfigurationRevision,
			],
		);
		const publications = new PostgresTemplatePublicationsV1({
			databaseUrl: testDatabase.databaseUrl,
		});
		const baseline = {
			...(await automaticInput().loadBinding()),
			publicationId: "baseline-1",
			templateId: deployedTarget.templateId,
			targetImageDigest: target.expectedImageDigest,
			validationRef: (await deployment.loadReleaseBinding()).candidate
				.catalogReadinessRevision,
		};
		try {
			await publications.prepare(baseline, administrator.userId);
			await publications.ready(baseline);
			await publications.activate(baseline);
			const before = await snapshot();
			expect((await scopedRequest(deployment)).status).toBe(404);
			expect(await snapshot()).toEqual(before);
			const registered = await deployment.loadReleaseBinding();
			const current = {
				...deployment,
				loadReleaseBinding: async () => ({
					...registered,
					candidate: {
						...registered.candidate,
						catalogPublication: {
							publicationId: baseline.publicationId,
							revision: 1,
						},
					},
				}),
			};
			expect((await scopedRequest(current, "register")).status).toBe(202);
			const afterRegistration = await snapshot();
			expect((await scopedRequest(current)).status).toBe(409);
			expect(await snapshot()).toEqual(afterRegistration);
			const workerKey = {
				issuer: "test-installation",
				keyVersion: "one",
				principalRef: "template-worker",
				deploymentRef: "deployment-test",
				publicationId: target.releaseId,
				key: randomBytes(32),
			};
			const replacement = {
				...baseline,
				publicationId: automaticPublicationId,
				expectedPreviousPublicationId: baseline.publicationId,
			};
			const enabled = {
				...current,
				automaticPublication: {
					...automaticInput(),
					loadBinding: async () => replacement,
				},
				candidate: {
					...current.candidate,
					workerAuthentication: { currentKey: async () => workerKey },
				},
			};
			const app = createProductionSingleAgentTemplateReleaseAppV1(enabled);
			try {
				const validation = await enabled.candidate.loadValidation(
					AbortSignal.timeout(5000),
				);
				const proof = {
					schemaVersion: 1,
					ready: true,
					imageRepository: input.imageRepository,
					catalogBinding: current.templates[0]?.modelBinding,
					catalogValidation: await current.templates[0]!.loadValidation!(
						AbortSignal.timeout(5000),
					),
					target: deployedTarget,
					validation,
				};
				const request = () =>
					new Request(
						"https://internal.test/internal/ops/standard-template-releases/" +
							target.releaseId +
							"/agent-worker-ready",
						{
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify(proof),
						},
					);
				expect((await app.app.fetch(request())).ok).toBe(false);
				const transport = createTemplatePublicationServiceTransportV1({
					currentKey: async () => workerKey,
					fetch: async (req) => app.app.fetch(req as Request),
				});
				const wrongTarget = new Request(request(), {
					body: JSON.stringify({
						...proof,
						target: { ...deployedTarget, agentId: "unrelated-agent" },
					}),
				});
				expect((await transport.request(wrongTarget)).ok).toBe(false);
				expect((await scopedRequest(enabled)).status).toBe(409);
				const deployed = current.templates[0];
				if (
					!deployed?.modelBinding ||
					!deployed.loadValidation ||
					!deployed.validationContext
				)
					throw new Error("Worker catalog fixture missing");
				const policy = { namespace: deployed.validationContext.namespace };
				const workerBase = {
					...deployed.modelBinding,
					imageRepository: input.imageRepository,
				};
				const scope = await readInstalledWorkerTemplateReleaseV1(
					{
						target: deployedTarget,
						catalogBinding: workerBase,
						validationContext: registered.candidate.validationContext,
						configurationRevision: registered.candidate.configurationRevision,
						modelId: registered.candidate.modelId,
						validation,
					},
					[workerBase],
					policy.namespace,
					async () =>
						JSON.stringify(
							await deployed.loadValidation!(AbortSignal.timeout(5000)),
						),
				);
				const publication = {
					origin: "https://internal.test",
					currentKey: async () => workerKey,
				};
				const send = vi.fn((req: Parameters<typeof fetch>[0]) =>
					Promise.resolve(app.app.fetch(req as Request)),
				);
				const worker = {
					policy,
					singleAgentTemplateRelease: scope,
					templateModelBindings: [workerBase],
					imageRepository: input.imageRepository,
					admissionPolicyRef: "policy_1",
					registrySubjectRef: "worker-subject",
					registry: workloadRegistryFixture(
						JSON.parse(
							JSON.parse(config).config.Labels[
								"io.agora.agent.runtime.manifest"
							],
						),
					),
				};
				if (!scope) throw new Error("Expected installed fixture");
				await expect(
					confirmInstalledAgentCandidateV1(
						{
							...worker,
							templateModelBindings: [
								workerBase,
								{
									...deployed.modelBinding,
									imageDigest: deployedTarget.targetImageDigest,
								},
							],
							singleAgentTemplateRelease: {
								...scope,
								installedContext: {
									...scope.installedContext,
									namespaceUid: "recreated-namespace",
								},
							},
						},
						publication,
						AbortSignal.timeout(5000),
						send,
					),
				).rejects.toThrow();
				expect(send).toHaveBeenCalledTimes(1);
				expect((await scopedRequest(enabled)).status).toBe(409);
				await expect(
					confirmInstalledAgentCandidateV1(
						{ ...worker, registry: workloadRegistryFixture() },
						publication,
						AbortSignal.timeout(5000),
						send,
					),
				).rejects.toThrow();
				expect((await scopedRequest(enabled)).status).toBe(409);
				const confirm = () =>
					confirmInstalledAgentCandidateV1(
						worker,
						publication,
						AbortSignal.timeout(5000),
						send,
					);
				await confirm();
				await expect(
					confirmInstalledAgentCandidateV1(
						{ ...worker, singleAgentTemplateRelease: undefined },
						publication,
						AbortSignal.timeout(5000),
						send,
					),
				).rejects.toThrow();
				expect((await scopedRequest(enabled)).status).toBe(409);
				await confirm();
				await expect(
					confirmInstalledAgentCandidateV1(
						{ ...worker, registry: workloadRegistryFixture() },
						publication,
						AbortSignal.timeout(5000),
						send,
					),
				).rejects.toThrow();
				expect((await scopedRequest(enabled)).status).toBe(409);
				await confirm();
				await db.unsafe(
					"update platform.template_publications set worker_receipt=jsonb_set(worker_receipt,'{identity,expiresAt}',to_jsonb((now()-interval '1 second')::text)) where id=$1",
					[target.releaseId],
				);
				expect((await scopedRequest(enabled)).status).toBe(409);
				await confirm();
				expect((await scopedRequest(enabled)).status).toBe(202);
				expect((await scopedRequest(enabled)).status).toBe(202);
				expect((await scopedRequest(enabled, "result")).status).toBe(200);
				const restartedReader = new PostgresAgentConfigurationQueryV1({
					databaseUrl: testDatabase.databaseUrl,
				});
				try {
					const committedTemplateReleases =
						await recoverWorkerTemplateReleasesV1(
							restartedReader,
							[workerBase],
							policy.namespace,
							async () =>
								JSON.stringify(
									await deployed.loadValidation!(AbortSignal.timeout(5000)),
								),
						);
					const restarted = {
						policy,
						templateModelBindings: [workerBase],
						committedTemplateReleases,
						singleAgentTemplateRelease: {
							...scope,
							target: { ...scope.target, agentId: "next-agent" },
						},
					};
					expect(
						workerTemplateBindingsForAgentV1(
							restarted,
							deployedTarget.agentId,
						).map((row) => row.imageDigest),
					).toContain(deployedTarget.targetImageDigest);
					expect(
						workerTemplateBindingsForAgentV1(restarted, "other-agent"),
					).toEqual([workerBase]);
				} finally {
					await restartedReader.close();
				}
				const afterCommit = await snapshot();
				expect(afterCommit.revisions).toHaveLength(before.revisions.length + 1);
				expect(afterCommit.revisions.at(-1)?.configuration).toMatchObject({
					source: { imageDigest: target.targetImageDigest },
				});
				expect(afterCommit.keys).toHaveLength(1);
				expect(
					await db.unsafe(
						"select publication_id,revision from platform.template_publication_catalog",
					),
				).toEqual([{ publication_id: baseline.publicationId, revision: "1" }]);
				const issued = afterCommit.revisions.at(-1)
					?.configuration as typeof original;
				const allowed = async (candidate: typeof original) => {
					const [row] = await db.unsafe(
						"select platform.permits_template_publication_source($1,$2::bigint,$3::text::jsonb) as allowed",
						[candidate.agentId, candidate.revision, JSON.stringify(candidate)],
					);
					return row?.allowed;
				};
				expect(
					await allowed({ ...issued, revision: issued.revision + 1 }),
				).toBe(true);
				expect(
					await allowed({
						...issued,
						agentId: "other-agent",
						revision: issued.revision + 1,
					}),
				).toBe(false);
				const changedSource = {
					...issued,
					revision: issued.revision + 1,
					source: { ...issued.source, admissionRevision: "changed-admission" },
				};
				expect(await allowed(changedSource)).toBe(false);
				const outbox = createPostgresOutboxStore({
					databaseUrl: testDatabase.databaseUrl,
				});
				const claimLease = async (publicationId: string) => {
					const claim = await outbox.claim({
						itemId: "publication-" + publicationId,
						leaseOwner: "publication-worker",
						leaseDurationMs: 60_000,
					});
					if (!claim) throw new Error("Expected a real publication lease");
					return {
						schemaVersion: 1 as const,
						itemId: claim.itemId,
						leaseOwner: claim.leaseOwner,
						deliveryFence: String(claim.deliveryFence),
					};
				};
				try {
					const baselineLease = await claimLease(baseline.publicationId);
					expect(await publications.batch(baseline, baselineLease)).toEqual([]);
					expect(
						await publications.finish(baseline, baselineLease),
					).toMatchObject({
						status: "completed",
					});
					expect(
						(await automaticRequest(app, "prepare-automatic")).status,
					).toBe(202);
					expect(
						(
							await automaticRequest(app, "worker-ready", {
								schemaVersion: 1,
								catalogRevision: replacement.catalogRevision,
								templateId: replacement.templateId,
								targetImageDigest: replacement.targetImageDigest,
							})
						).status,
					).toBe(202);
					expect(
						(await automaticRequest(app, "activate-automatic")).status,
					).toBe(202);
					expect(
						await allowed({ ...issued, revision: issued.revision + 1 }),
					).toBe(false);
					expect((await scopedRequest(enabled)).status).toBe(404);
					expect((await scopedRequest(enabled, "result")).status).toBe(200);
					if (registration === "revoked") {
						expect(
							(await scopedRequest(enabled, "revoke-registration")).status,
						).toBe(202);
					}
					const response = await automaticRequest(
						app,
						"run-automatic",
						await claimLease(replacement.publicationId),
					);
					expect(response.status).toBe(202);
					expect(await response.json()).toMatchObject({
						status: "completed",
						counts: { applied: 1, rejected: 0 },
					});
					const updated = await snapshot();
					expect(updated.agent?.current_configuration_revision).toBe(
						String(issued.revision + 1),
					);
					expect(updated.revisions.at(-1)?.configuration).toMatchObject({
						agentId: deployedTarget.agentId,
						revision: issued.revision + 1,
						source: { imageDigest: replacement.targetImageDigest },
					});
				} finally {
					await outbox.close();
				}
			} finally {
				await app.close();
			}
		} finally {
			await publications.close();
		}
	}

	it("rolls back the scoped release when its Worker receipt expires while the outbox write waits", async () => {
		const deployment = await scopedDeployment();
		expect((await scopedRequest(deployment, "register")).status).toBe(202);
		await confirmFixtureWorker(deployment);
		const before = await snapshot();
		await db.unsafe(
			"update platform.template_publications set worker_receipt=jsonb_set(worker_receipt,'{identity,expiresAt}',to_jsonb((clock_timestamp()+interval '5 seconds')::text)) where id=$1",
			[target.releaseId],
		);
		let applying: Promise<Response> | undefined;
		await db.begin(async (blocked) => {
			await blocked.unsafe("lock table platform.outbox_items in share mode");
			const [lock] = await blocked.unsafe("select pg_backend_pid() as pid");
			applying = scopedRequest(deployment);
			await vi.waitFor(
				async () => {
					const waiting = await db.unsafe(
						"select 1 from pg_stat_activity where $1::int=any(pg_blocking_pids(pid))",
						[lock!.pid],
					);
					expect(waiting.length).toBeGreaterThan(0);
				},
				{ timeout: 4000, interval: 25 },
			);
			await blocked.unsafe(
				"select pg_sleep(greatest(0,extract(epoch from ((worker_receipt->'identity'->>'expiresAt')::timestamptz-clock_timestamp())))) from platform.template_publications where id=$1",
				[target.releaseId],
			);
		});
		expect((await applying)?.status).toBe(404);
		expect(await snapshot()).toEqual(before);
		expect(
			await db.unsafe(
				"select id from platform.template_publication_targets where publication_id=$1",
				[target.releaseId],
			),
		).toEqual([]);
	});
	it("exposes the deployed Codex binding for model edits only after this Agent commits its source", async () => {
		const deployment = await scopedDeployment();
		const release = createProductionSingleAgentTemplateReleaseAppV1(deployment);
		try {
			const proposed = {
				...original.source,
				imageDigest: target.targetImageDigest,
			};
			await expect(
				release.readCommittedModelBinding(target.agentId, proposed),
			).resolves.toBeNull();
			expect((await scopedRequest(deployment, "register")).status).toBe(202);
			await confirmFixtureWorker(deployment);
			expect((await scopedRequest(deployment)).status).toBe(202);
			const current = await newPostgresSource();
			await expect(
				release.readCommittedModelBinding(target.agentId, current),
			).resolves.toMatchObject({
				templateId: target.templateId,
				imageDigest: target.targetImageDigest,
				driver: "codex",
			});
			await expect(
				release.readCommittedModelBinding("other-agent", current),
			).resolves.toBeNull();
			await expect(
				release.readCommittedModelBinding(target.agentId, {
					...current,
					admissionRevision: "other-admission",
				}),
			).resolves.toBeNull();
		} finally {
			await release.close();
		}
		async function newPostgresSource() {
			const query = new PostgresAgentConfigurationQueryV1({
				databaseUrl: testDatabase.databaseUrl,
			});
			try {
				const record = await query.readStandardTemplateReleaseAuthority({
					agentId: target.agentId,
					templateId: target.templateId,
				});
				if (record.outcome !== "found")
					throw new Error("expected committed test Agent");
				return record.source;
			} finally {
				await query.close();
			}
		}
	});

	it("uses the separately adopted image only on the named Agent release", async () => {
		const deployment = await scopedDeployment();
		expect((await scopedRequest(deployment, "register")).status).toBe(202);
		await confirmFixtureWorker(deployment);
		expect((await scopedRequest(deployment)).status).toBe(202);
		expect((await scopedRequest(deployment, "result")).status).toBe(200);
		const [consumed] = await db.unsafe(
			"select t.configuration_revision,t.target->'workerReceipt'->'identity'->>'principalRef' as principal from platform.template_publication_targets t where t.publication_id=$1 and t.agent_id=$2",
			[target.releaseId, target.agentId],
		);
		expect(consumed).toEqual({
			configuration_revision: String(target.expectedConfigurationRevision + 1),
			principal: "template-worker",
		});
		const state = await snapshot();
		expect(state.revisions.at(-1)).toMatchObject({
			configuration: {
				source: { imageDigest: target.targetImageDigest },
				secrets: original.secrets,
				channels: original.channels,
			},
		});
		expect(state.keys).toHaveLength(1);
		const registryFetch = vi.fn(input.registry.fetch);
		const ordinary = createDeploymentAdmissionsV1({
			...deployment,
			registry: { ...input.registry, fetch: registryFetch },
			currentIdentity: async () => ({
				...administrator,
				userId: "employee",
				roles: ["employee"],
			}),
		});
		const employeeImage = await ordinary.imageAdmission.admitImage({
			schemaVersion: 1,
			agentId: "employee-agent",
			requestId: "create",
			traceId: "trace-create",
			requested: { kind: "standard", templateId: target.templateId },
		});
		expect(employeeImage).toMatchObject({
			status: "admitted",
			source: { kind: "standard", imageDigest: target.expectedImageDigest },
		});
		const manifests = registryFetch.mock.calls
			.map(([call]) =>
				decodeURIComponent(
					new URL(call instanceof Request ? call.url : String(call)).pathname,
				),
			)
			.filter((path) => path.includes("/manifests/"));
		expect(manifests).toEqual([
			"/v2/codex/manifests/" + target.expectedImageDigest,
		]);
	});

	it.each([
		"missing grant",
		"wrong installation",
		"wrong model",
		"changed catalog",
		"replaced adoption",
		"candidate only",
		"extra operator",
		"revoked",
		"registry denied",
	] as const)(
		"refuses a separately adopted image with %s before committing",
		async (fault) => {
			const deployment = await scopedDeployment();
			expect((await scopedRequest(deployment, "register")).status).toBe(202);
			await confirmFixtureWorker(deployment);
			const binding = await deployment.loadReleaseBinding();
			const validation = (await deployment.candidate.loadValidation(
				AbortSignal.timeout(5000),
			)) as { candidate: unknown };
			if (fault === "wrong installation")
				binding.candidate.validationContext = {
					...binding.candidate.validationContext,
					namespaceUid: "elsewhere",
				};
			if (fault === "changed catalog")
				deployment.templates[0]!.configurationRevision = "new-catalog-revision";
			if (fault === "replaced adoption")
				binding.candidate.adoptedReadinessRevision = "different-adoption";
			if (fault === "wrong model") binding.candidate.modelId = "another-model";
			if (fault === "extra operator")
				binding.operatorIds = [administrator.userId, "another-operator"];
			if (fault === "registry denied") registryMode = "denied";
			if (fault === "revoked")
				registryHook = async () => {
					binding.operatorIds = [];
				};
			const before = await snapshot();
			const response = await scopedRequest({
				...deployment,
				candidate: {
					...deployment.candidate,
					loadValidation:
						fault === "candidate only"
							? async () => validation.candidate
							: deployment.candidate.loadValidation,
				},
				loadReleaseBinding:
					fault === "missing grant"
						? input.loadReleaseBinding
						: async () => binding,
			});
			expect(response.status).toBeGreaterThanOrEqual(400);
			expect(await snapshot()).toEqual(before);
		},
	);

	it.each([
		"2000-01-01T00:00:00Z",
		"9999-02-31T12:00:00Z",
		"2099-12-01T12:00:00",
	])(
		"rejects a closed or invalid deployment window %s without writing",
		async (deadline) => {
			releaseExpiresAt = deadline;
			const before = await snapshot();
			expect((await apply()).status).toBe(404);
			expect(await snapshot()).toEqual(before);
		},
	);
	it("rejects a deployment window removed during Registry admission", async () => {
		releaseExpiresAt = new Date(Date.now() + 60_000).toISOString();
		registryHook = async () => {
			releaseExpiresAt = undefined;
		};
		const before = await snapshot();
		expect((await apply()).status).toBe(404);
		expect(await snapshot()).toEqual(before);
	});
	it("reads only the bound operator's original result and never creates a missing release", async () => {
		const path = `/internal/ops/standard-template-releases/${target.releaseId}/result`;
		const before = await snapshot();
		expect(
			(await apply({ schemaVersion: 1 }, "unknown-key", path)).status,
		).toBe(404);
		expect(await snapshot()).toEqual(before);
		const accepted = await apply();
		expect(accepted.status).toBe(202);
		const committed = await snapshot();
		const result = await apply({ schemaVersion: 1 }, "release_key", path);
		expect(result.status).toBe(200);
		expect(await result.json()).toEqual(await accepted.json());
		const differentBytes = await fetch(`${origin}${path}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"Idempotency-Key": "release_key",
			},
			body: '{ "schemaVersion": 1 }',
		});
		expect(differentBytes.status).toBe(409);
		expect((await apply({ schemaVersion: 1 }, "fresh-key", path)).status).toBe(
			404,
		);
		actor = { ...administrator, userId: "other-operator" };
		operators = [...operators, actor.userId];
		expect(
			(await apply({ schemaVersion: 1 }, "release_key", path)).status,
		).toBe(404);
		actor = administrator;
		operators = [];
		expect(
			(await apply({ schemaVersion: 1 }, "release_key", path)).status,
		).toBe(404);
		expect(await snapshot()).toEqual(committed);
	});
	it("checks the current window when reading the original idempotent result", async () => {
		releaseExpiresAt = new Date(Date.now() + 60_000).toISOString();
		expect((await apply()).status).toBe(202);
		const committed = await snapshot();
		expect((await apply()).status).toBe(202);
		releaseExpiresAt = "2000-01-01T00:00:00Z";
		expect((await apply()).status).toBe(404);
		expect(await snapshot()).toEqual(committed);
	});
	it("uses database time for a committed result when the API clock lags", async () => {
		releaseExpiresAt = new Date(Date.now() + 60_000).toISOString();
		expect((await apply()).status).toBe(202);
		const before = await snapshot();
		const [row] = await db.unsafe(
			"select clock_timestamp() - interval '2 minutes' as deadline",
		);
		if (!(row?.deadline instanceof Date))
			throw new Error("expected PostgreSQL time");
		releaseExpiresAt = row.deadline.toISOString();
		// Simulate an application clock behind the database. Both Date.now() and new Date() use this instant.
		vi.useFakeTimers({
			toFake: ["Date"],
			now: row.deadline.getTime() - 60_000,
		});
		try {
			expect((await apply()).status).toBe(404);
		} finally {
			vi.useRealTimers();
		}
		expect(await snapshot()).toEqual(before);
	});
	it("enforces a deadline exposed by a deployment adapter getter", async () => {
		const app = createProductionSingleAgentTemplateReleaseAppV1({
			...input,
			loadReleaseBinding: async () =>
				Object.assign(
					Object.create({
						get expiresAt() {
							return "2000-01-01T00:00:00Z";
						},
					}),
					await input.loadReleaseBinding(),
				),
		});
		try {
			const result = await app.app.request(
				`/internal/ops/standard-template-releases/${target.releaseId}/apply`,
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						"Idempotency-Key": "adapter-getter",
					},
					body: JSON.stringify({ schemaVersion: 1 }),
				},
			);
			expect(result.status).toBe(404);
		} finally {
			await app.close();
		}
	});
	it.each([
		"expired",
		"revoked",
		"shortened",
		"superseded",
		"operator disabled",
		"role removed",
		"session closed",
		"identity revised",
	])(
		"rolls back all writes when the deployment approval is %s while the Agent is locked",
		async (change) => {
			const before = await snapshot();
			let pending: Promise<Response> | undefined;
			let restoreClock: (() => void) | undefined;
			try {
				await db.begin(async (transaction) => {
					const [lock] = await transaction.unsafe(
						"select pg_backend_pid() as pid from platform.agents where id=$1 for update",
						[original.agentId],
					);
					const [window] = await transaction.unsafe(
						"select clock_timestamp() + make_interval(secs => $1::int) as deadline",
						[change === "expired" ? 5 : 60],
					);
					if (
						!(window?.deadline instanceof Date) ||
						typeof lock?.pid !== "number"
					)
						throw new Error("expected PostgreSQL deadline and lock owner");
					releaseExpiresAt = window.deadline.toISOString();
					pending = apply();
					await vi.waitFor(
						async () => {
							const blocked = await db.unsafe(
								"select 1 from pg_stat_activity where $1::int = any(pg_blocking_pids(pid))",
								[lock.pid],
							);
							expect(blocked.length).toBeGreaterThan(0);
						},
						{ timeout: 4_000, interval: 25 },
					);
					switch (change) {
						case "expired": {
							// Keep the deployment reader's clock inside the window to exercise the independent database deadline.
							const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
							restoreClock = () => clock.mockRestore();
							await transaction.unsafe(
								"select pg_sleep(greatest(0, extract(epoch from ($1::timestamptz - clock_timestamp()))))",
								[releaseExpiresAt],
							);
							break;
						}
						case "revoked":
							operators = [];
							break;
						case "shortened":
							releaseExpiresAt = new Date(
								window.deadline.getTime() - 10_000,
							).toISOString();
							break;
						case "operator disabled":
							actor = { ...administrator, accountStatus: "disabled" };
							break;
						case "role removed":
							actor = { ...administrator, roles: ["employee"] };
							break;
						case "session closed":
							actor = null;
							break;
						case "identity revised":
							actor = { ...administrator, authorizationRevision: "identity_2" };
							break;
						case "superseded":
							bindingTarget = { ...target, releaseId: "successor" };
							break;
					}
				});
				expect((await pending)?.status).toBe(404);
				expect(await snapshot()).toEqual(before);
			} finally {
				restoreClock?.();
				await pending;
			}
		},
		15_000,
	);
	it("prepares a durable automatic publication through the existing protected release namespace", async () => {
		const app = automaticApp();
		try {
			const response = await automaticRequest(app, "prepare-automatic");
			expect(response.status).toBe(202);
			expect(await response.json()).toMatchObject({
				schemaVersion: 1,
				publicationId: automaticPublicationId,
				status: "prepared",
			});
		} finally {
			await app.close();
		}
	});
	it("activates the original publication only after the Worker confirms the target catalog", async () => {
		const app = automaticApp();
		try {
			expect((await automaticRequest(app, "prepare-automatic")).status).toBe(
				202,
			);
			const waiting = await automaticRequest(app, "activate-automatic");
			expect(waiting.status).toBe(409);
			expect(waiting.headers.get("retry-after")).toBe("5");
			expect(
				(
					await automaticRequest(app, "worker-ready", {
						schemaVersion: 1,
						catalogRevision: "catalog-2",
						templateId: target.templateId,
						targetImageDigest: target.targetImageDigest,
					})
				).status,
			).toBe(202);
			const activated = await automaticRequest(app, "activate-automatic");
			expect(activated.status).toBe(202);
			expect(await activated.json()).toMatchObject({ status: "active" });
			expect((await automaticRequest(app, "activate-automatic")).status).toBe(
				202,
			);
			const jobs = await db.unsafe(
				"select operation from platform.outbox_items where scope_type='template_publication'",
			);
			expect(jobs).toEqual([{ operation: "standard_template.publish.v1" }]);
		} finally {
			await app.close();
		}
	});
	it("automatically commits the new desired digest for a stopped Agent without impersonating the approver", async () => {
		await db.unsafe(
			"update platform.agent_applications set status='stopped',desired_state='stopped',service_availability=null where agent_id=$1",
			[original.agentId],
		);
		await seedPriorHistory();
		const sandboxId = "5d4b4c4a-afb1-4014-9662-a4fb1062405c";
		await db.unsafe(
			`insert into platform.session_sandbox_allocations
				(sandbox_id, conversation_id, agent_id, actor_id, principal_type, channel_id,
				 session_generation, resource_name, workspace_scope, status, desired_state,
				 resource_fence, resource_policy, resource_observation, created_at, updated_at)
			 select $1, id, agent_id, actor_id, principal_type, channel_id, session_generation,
			         'sandbox-' || $1, $1, 'stopped', 'stopped', 7, $2::jsonb,
			         '{"status":"stopped","resources":[{"kind":"PersistentVolumeClaim","name":"prior-workspace","uid":"prior-pvc"}]}'::jsonb, now(), now()
			 from platform.conversations where id='prior-session' and agent_id=$3`,
			[
				sandboxId,
				JSON.stringify({ imageDigest: original.source.imageDigest }),
				original.agentId,
			],
		);
		await db.unsafe(
			"update platform.conversation_executions set sandbox_id=$1 where execution_id='prior-execution'",
			[sandboxId],
		);
		const readAllocations = () =>
			db.unsafe(
				"select to_jsonb(s) as allocation from platform.session_sandbox_allocations s where s.agent_id=$1",
				[original.agentId],
			);
		const priorAllocation = await readAllocations();
		const priorHistory = await readPriorHistory();
		const app = automaticApp();
		const outbox = createPostgresOutboxStore({
			databaseUrl: testDatabase.databaseUrl,
		});
		try {
			expect((await automaticRequest(app, "prepare-automatic")).status).toBe(
				202,
			);
			expect(
				(
					await automaticRequest(app, "worker-ready", {
						schemaVersion: 1,
						catalogRevision: "catalog-2",
						templateId: target.templateId,
						targetImageDigest: target.targetImageDigest,
					})
				).status,
			).toBe(202);
			expect((await automaticRequest(app, "activate-automatic")).status).toBe(
				202,
			);
			const claim = await outbox.claim({
				itemId: `publication-${automaticPublicationId}`,
				leaseOwner: "publisher-test",
				leaseDurationMs: 60_000,
			});
			expect(claim).not.toBeNull();
			const response = await automaticRequest(app, "run-automatic", {
				schemaVersion: 1,
				itemId: claim?.itemId,
				leaseOwner: claim?.leaseOwner,
				deliveryFence: String(claim?.deliveryFence),
			});
			expect(response.status).toBe(202);
			expect(await response.json()).toMatchObject({
				counts: { applied: 1, rejected: 0 },
			});
			expect(await readAllocations()).toEqual(priorAllocation);
			expect(await readPriorHistory()).toEqual(priorHistory);
			expect(
				await db.unsafe(
					"select count(*)::int as count from platform.conversations where agent_id=$1",
					[original.agentId],
				),
			).toEqual([{ count: 1 }]);
			expect(
				await db.unsafe(
					"select count(*)::int as count from platform.conversation_executions where agent_id=$1",
					[original.agentId],
				),
			).toEqual([{ count: 1 }]);
			const result = await snapshot();
			expect(result.agent?.current_configuration_revision).toBe("8");
			const committed = result.revisions.at(-1)?.configuration as
				| typeof original
				| undefined;
			expect(committed?.source.imageDigest).toBe(target.targetImageDigest);
			expect({
				...committed,
				source: original.source,
				revision: original.revision,
			}).toEqual(original);
			expect(result.owners).toEqual([{ owner_id: "owner_01" }]);
			const [management] = await db.unsafe(
				"select status,desired_state,management_revision,fence from platform.agent_applications where agent_id=$1",
				[original.agentId],
			);
			expect(management).toEqual({
				status: "stopped",
				desired_state: "stopped",
				management_revision: "11",
				fence: "1",
			});
			const [audit] = await db.unsafe(
				"select actor_type,actor_id,details from platform.audit_events where agent_id=$1",
				[original.agentId],
			);
			expect(audit).toMatchObject({
				actor_type: "service",
				actor_id: "template-publisher",
				details: {
					approvedBy: administrator.userId,
					publicationId: automaticPublicationId,
				},
			});
		} finally {
			await app.close();
			await outbox.close();
		}
	});
	it("skips a previously released Agent while publishing to all 258 peers on other digests", async () => {
		// The operator switches this Agent through the manual V1 entry point before the catalog publishes the same image.
		const manual = await apply();
		expect(manual.status).toBe(202);
		expect(await manual.json()).toMatchObject({
			agentId: original.agentId,
			configurationRevision: 8,
		});
		const records = Array.from({ length: 258 }, (_, i) => ({
			id: `auto-agent-${String(i).padStart(4, "0")}`,
			configuration: {
				...structuredClone(original),
				agentId: `auto-agent-${String(i).padStart(4, "0")}`,
				source: {
					...original.source,
					imageDigest:
						i % 2 === 0
							? original.source.imageDigest
							: `sha256:${"b".repeat(64)}`,
				},
			},
		}));
		await db.unsafe(
			"insert into platform.agents(id,current_configuration_revision,authorization_revision) select x->>'id',7,'authorization_9' from jsonb_array_elements($1::text::jsonb) x",
			[JSON.stringify(records)],
		);
		await db.unsafe(
			"insert into platform.agent_configuration_revisions(agent_id,revision,source_reference,configuration,created_at) select x->>'id',7,$2,x->'configuration',now() from jsonb_array_elements($1::text::jsonb) x",
			[JSON.stringify(records), target.templateId],
		);
		await db.unsafe(
			"insert into platform.agent_applications(id,agent_id,applicant_id,name,description,status,trace_id,request_id,submitted_at,management_revision,approval_revision,desired_state,workload_revision,fence) select 'app-'||(x->>'id'),x->>'id','owner_01','Synthetic Agent','Synthetic publication batch','stopped','trace-seed','request-seed',now(),11,1,'stopped',1,1 from jsonb_array_elements($1::text::jsonb) x",
			[JSON.stringify(records)],
		);
		await db.unsafe(
			"insert into platform.agent_owners(agent_id,owner_id,created_at) select x->>'id','owner_01',now() from jsonb_array_elements($1::text::jsonb) x",
			[JSON.stringify(records)],
		);
		const app = automaticApp();
		const outbox = createPostgresOutboxStore({
			databaseUrl: testDatabase.databaseUrl,
		});
		try {
			expect((await automaticRequest(app, "prepare-automatic")).status).toBe(
				202,
			);
			expect(
				(
					await automaticRequest(app, "worker-ready", {
						schemaVersion: 1,
						catalogRevision: "catalog-2",
						templateId: target.templateId,
						targetImageDigest: target.targetImageDigest,
					})
				).status,
			).toBe(202);
			expect((await automaticRequest(app, "activate-automatic")).status).toBe(
				202,
			);
			const lease = await outbox.claim({
				itemId: `publication-${automaticPublicationId}`,
				leaseOwner: "publisher-test",
				leaseDurationMs: 60_000,
			});
			expect(lease).not.toBeNull();
			let previous = 0;
			let finished = false;
			for (let i = 0; i < 5; i++) {
				const response = await automaticRequest(app, "run-automatic", {
					schemaVersion: 1,
					itemId: lease?.itemId,
					leaseOwner: lease?.leaseOwner,
					deliveryFence: String(lease?.deliveryFence),
				});
				expect(response.status).toBe(202);
				const result = TemplatePublicationStatusV1Schema.parse(
					await response.json(),
				);
				expect(result.counts.applied - previous).toBeLessThanOrEqual(256);
				previous = result.counts.applied;
				if (result.status === "completed") {
					finished = true;
					break;
				}
			}
			expect(finished).toBe(true);
			expect(previous).toBe(258);
			const [agent] = await db.unsafe(
				"select current_configuration_revision,authorization_revision from platform.agents where id=$1",
				[original.agentId],
			);
			expect(agent).toEqual({
				current_configuration_revision: "8",
				authorization_revision: "authorization_9",
			});
			expect(
				await db.unsafe(
					"select id from platform.template_publication_targets where publication_id=$1 and agent_id=$2",
					[automaticPublicationId, original.agentId],
				),
			).toEqual([]);
			expect(
				await db.unsafe(
					"select revision from platform.agent_configuration_revisions where agent_id=$1 order by revision",
					[original.agentId],
				),
			).toEqual([{ revision: "7" }, { revision: "8" }]);
			const [totals] = await db.unsafe(
				"select count(*)::int as count from platform.agents a join platform.agent_configuration_revisions c on c.agent_id=a.id and c.revision=a.current_configuration_revision where c.configuration->'source'->>'imageDigest'=$1",
				[target.targetImageDigest],
			);
			expect(totals?.count).toBe(259);
		} finally {
			await app.close();
			await outbox.close();
		}
	}, 70_000); // Includes database setup and the real 60-second publication lease.
	it("preserves the original per-Agent result after losing the response and reclaiming the outbox", async () => {
		let app = automaticApp();
		const outbox = createPostgresOutboxStore({
			databaseUrl: testDatabase.databaseUrl,
		});
		try {
			await automaticRequest(app, "prepare-automatic");
			await automaticRequest(app, "worker-ready", {
				schemaVersion: 1,
				catalogRevision: "catalog-2",
				templateId: target.templateId,
				targetImageDigest: target.targetImageDigest,
			});
			await automaticRequest(app, "activate-automatic");
			const first = await outbox.claim({
				itemId: `publication-${automaticPublicationId}`,
				leaseOwner: "publisher-original",
				leaseDurationMs: 60_000,
			});
			expect(first).not.toBeNull();
			await automaticRequest(app, "run-automatic", {
				schemaVersion: 1,
				itemId: first?.itemId,
				leaseOwner: first?.leaseOwner,
				deliveryFence: String(first?.deliveryFence),
			});
			const before = await db.unsafe(
				"select actor_id,idempotency_key,request_digest,result from platform.idempotency_records order by id",
			);
			await app.close();
			app = automaticApp();
			await db.unsafe(
				"update platform.outbox_items set lease_expires_at=clock_timestamp()-interval '1 second' where scope_type='template_publication'",
			);
			const recovered = await outbox.claim({
				itemId: `publication-${automaticPublicationId}`,
				leaseOwner: "publisher-recovery",
				leaseDurationMs: 60_000,
			});
			expect(recovered?.deliveryFence).toBe(2n);
			const response = await automaticRequest(app, "run-automatic", {
				schemaVersion: 1,
				itemId: recovered?.itemId,
				leaseOwner: recovered?.leaseOwner,
				deliveryFence: String(recovered?.deliveryFence),
			});
			expect(response.status).toBe(202);
			expect(await response.json()).toMatchObject({
				status: "completed",
				counts: { applied: 1 },
			});
			expect(
				await db.unsafe(
					"select actor_id,idempotency_key,request_digest,result from platform.idempotency_records order by id",
				),
			).toEqual(before);
			expect((await snapshot()).agent?.current_configuration_revision).toBe(
				"8",
			);
		} finally {
			await app.close();
			await outbox.close();
		}
	});
	it("rejects lost operator qualification after Registry admission without publishing any new configuration", async () => {
		const app = automaticApp();
		const outbox = createPostgresOutboxStore({
			databaseUrl: testDatabase.databaseUrl,
		});
		try {
			await automaticRequest(app, "prepare-automatic");
			await automaticRequest(app, "worker-ready", {
				schemaVersion: 1,
				catalogRevision: "catalog-2",
				templateId: target.templateId,
				targetImageDigest: target.targetImageDigest,
			});
			await automaticRequest(app, "activate-automatic");
			const lease = await outbox.claim({
				itemId: `publication-${automaticPublicationId}`,
				leaseOwner: "publisher-test",
				leaseDurationMs: 60_000,
			});
			expect(lease).not.toBeNull();
			registryHook = async () => {
				operators = [];
			};
			const response = await automaticRequest(app, "run-automatic", {
				schemaVersion: 1,
				itemId: lease?.itemId,
				leaseOwner: lease?.leaseOwner,
				deliveryFence: String(lease?.deliveryFence),
			});
			expect(response.status).toBe(403);
			expect((await snapshot()).agent?.current_configuration_revision).toBe(
				"7",
			);
			expect((await snapshot()).keys).toHaveLength(0);
			const [saved] = await db.unsafe(
				"select status,target from platform.template_publication_targets",
			);
			expect(saved?.status).toBe("unknown");
		} finally {
			await app.close();
			await outbox.close();
		}
	});
	async function seedPriorHistory() {
		await db.unsafe(
			`insert into platform.agent_management_history
				(agent_id, revision, application_id, subject_type, subject_id, operation, from_status, to_status, occurred_at)
			 values ($1, 11, 'application_01', 'agent', $1, 'observe_creation_succeeded', 'creating', 'available', now())`,
			[original.agentId],
		);
		await db.unsafe(
			`insert into platform.conversations
				(id, agent_id, actor_id, channel_id, status, session_generation, authorization_revision)
			 values ('prior-session', $1, 'owner_01', 'web', 'ready', 1, 'authorization_9')`,
			[original.agentId],
		);
		await db.unsafe(
			`insert into platform.conversation_executions
				(execution_id, conversation_id, agent_id, actor_id, channel_id, turn_id, status, session_generation,
				 authorization_revision, model_configuration_revision, model_option_id, reasoning_level, created_at)
			 values ('prior-execution', 'prior-session', $1, 'owner_01', 'web', 'prior-turn', 'completed', 1,
			         'authorization_9', 7, 'model_primary', 'medium', now())`,
			[original.agentId],
		);
		await db.unsafe(
			`insert into platform.conversation_messages
				(message_id, conversation_id, actor_id, role, text, execution_id, status, created_at)
			 values ('prior-message', 'prior-session', 'owner_01', 'user', 'Synthetic history', 'prior-execution', 'submitted', now())`,
		);
	}
	function readPriorHistory() {
		return db.unsafe(
			`select to_jsonb(r) as configuration, to_jsonb(h) as management,
				to_jsonb(c) as conversation, to_jsonb(e) as execution, to_jsonb(m) as message
			 from platform.agent_configuration_revisions r
			 join platform.agent_management_history h on h.agent_id = r.agent_id
			 join platform.conversations c on c.agent_id = r.agent_id
			 join platform.conversation_executions e on e.conversation_id = c.id and e.agent_id = c.agent_id
			 join platform.conversation_messages m on m.conversation_id = c.id and m.execution_id = e.execution_id
			 where r.agent_id = $1 and r.revision = 7 and h.revision = 11 and m.message_id = 'prior-message'`,
			[original.agentId],
		);
	}
	async function publishAndVerifyCapacity(
		state: "running" | "stopped",
		workspace: "legacy" | "emptyDir",
	) {
		const catalog = catalogFixture();
		const configuration = {
			...original,
			secrets: [],
			modelConfiguration: {
				...original.modelConfiguration!,
				catalogRevision: catalog.revision,
				options: original.modelConfiguration!.options.map((option) => ({
					...option,
					endpointId: catalog.endpoints[0]!.endpointId,
				})),
			},
		};
		await db.unsafe(
			"update platform.agent_configuration_revisions set configuration=$2::text::jsonb where agent_id=$1 and revision=7",
			[original.agentId, JSON.stringify(configuration)],
		);
		const kubernetes = fakeKubernetesApi();
		const name = workloadResourceNameV1(original.agentId);
		const volume = () =>
			kubernetes.client.read("PersistentVolumeClaim", name + "-data");
		const pod = () => kubernetes.client.read("Pod", name + "-0");
		const transaction = new PostgresAgentManagementTransactionV1({
			databaseUrl: testDatabase.databaseUrl,
		});
		const management = createAgentManagementV1(transaction);
		const lifecycle = async (command: "stop_agent" | "restart_agent") => {
			const [application] = await db.unsafe(
				"select management_revision from platform.agent_applications where agent_id=$1",
				[original.agentId],
			);
			const result = await management.executeManagementCommand(
				{
					schemaVersion: 1,
					command,
					agentId: original.agentId,
					expectedRevision: Number(application?.management_revision),
					idempotencyKey: command,
					requestId: command,
					traceId: "trace-lifecycle",
				},
				{
					schemaVersion: 1,
					userId: "owner_01",
					accountStatus: "active",
					organizationIds: [],
					isAdministrator: false,
				},
			);
			expect(result.outcome).toBe("accepted");
		};
		const app = automaticApp();
		const keys = generateKeyPairSync("ed25519");
		const signing = {
			workerId: "publisher-workload",
			issuer: "platform",
			keyId: "publisher-key",
			privateKey: keys.privateKey,
		};
		const runtimeAuth = {
			workerId: signing.workerId,
			grantIssuer: signing.issuer,
			grantKeyId: signing.keyId,
			grantPublicKey: keys.publicKey
				.export({ type: "spki", format: "pem" })
				.toString(),
			serviceTokenSecret: { name: "publisher-transport", key: "token" },
		};
		const serviceToken = "synthetic-transport-token";
		const basePolicy = {
			...workloadTestPolicy,
			runtimeAuth,
			codexContainerBoundaryEnabled: true,
		};
		const targetPolicy = {
			...basePolicy,
			resources: {
				...workloadTestPolicy.resources,
				limits: { cpu: "200m", memory: "256Mi" },
			},
		};
		const oldCapacity = {
			schemaVersion: 1 as const,
			imageDigest: target.expectedImageDigest,
			resourceProfileRef: workloadTestPolicy.resourceProfileRef,
			resourceConfigurationHash:
				workloadResourceConfigurationHashV1(basePolicy),
			maximumConcurrentExecutions: 1,
			conformanceEvidenceHash: "a".repeat(64),
		};
		const targetCapacity = {
			...oldCapacity,
			imageDigest: target.targetImageDigest,
			resourceConfigurationHash:
				workloadResourceConfigurationHashV1(targetPolicy),
			maximumConcurrentExecutions: 2,
			conformanceEvidenceHash: "b".repeat(64),
		};
		const reader = openPostgresWorkloadStateReaderV1(testDatabase);
		const workerOptions = {
			databaseUrl: testDatabase.databaseUrl,
			workerId: signing.workerId,
			client: kubernetes.client,
			policy: targetPolicy,
			containerBoundaryServiceToken: serviceToken,
			executionCapacityProfiles: [targetCapacity],
			runtimeModelVersion: 4,
			modelCatalog: createFakeModelCatalogAdapterV1(catalog),
			templateModelBindings: [
				...[target.expectedImageDigest, target.targetImageDigest].map(
					(imageDigest) => ({
						templateId: target.templateId,
						imageDigest,
						driver: "codex" as const,
						protocol: "openai-responses-v1" as const,
					}),
				),
			],
			registry: workloadRegistryFixture(
				JSON.parse(
					JSON.parse(config).config.Labels["io.agora.agent.runtime.manifest"],
				),
			),
			admissionPolicyRef: "policy-a",
			registrySubjectRef: "subject-a",
			decryptor: {
				decrypt: async () => ({
					outcome: "failed" as const,
					code: "SECRET_KEY_UNAVAILABLE" as const,
				}),
			},
			fetch: async () => new Response("ok"),
			probeRuntime: async () => ({
				core: "passed" as const,
				capabilities: {},
			}),
			pollIntervalMs: 20,
			log: () => {},
			...{
				automaticTemplatePublications: [
					{
						publicationId: automaticPublicationId,
						catalogRevision: "catalog-2",
						templateId: target.templateId,
						targetImageDigest: target.targetImageDigest,
						origin: "https://publication.test",
						request: async (request: Request) => {
							const headers = new Headers(request.headers);
							headers.set("x-test-publication-service", "valid");
							return app.app.fetch(new Request(request, { headers }));
						},
					},
				],
			},
		} satisfies PlatformWorkloadWorkerOptionsV1;
		let worker = createPlatformWorkloadWorkerV1({
			...workerOptions,
			policy: basePolicy,
			executionCapacityProfiles: [oldCapacity],
			automaticTemplatePublications: [],
		});
		const resolveBusiness = createProductionConversationRuntimeResolverV2({
			workload: workerOptions,
			signing,
			serviceToken,
		});
		const submitTarget = (workload: WorkloadReconciliationStateV1) =>
			resolveBusiness({
				agentId: original.agentId,
				workload,
				purpose: "business",
				command: "turn.submit",
				signal: new AbortController().signal,
			});
		const waitForPhase = (phase: "ready" | "stopped") =>
			vi.waitFor(
				async () => {
					const current = await reader.readCurrentState(original.agentId);
					expect.assert(current);
					expect(current.phase).toBe(phase);
					return current;
				},
				{ timeout: 8_000, interval: 25 },
			);
		const waitForImage = (digest: string) =>
			vi.waitFor(
				async () => {
					expect(await pod()).toMatchObject({
						spec: {
							containers: [
								expect.objectContaining({
									image: workloadTestPolicy.imageRepository + "@" + digest,
								}),
							],
						},
					});
				},
				{ timeout: 8_000, interval: 25 },
			);
		try {
			await seedPriorHistory();
			const priorHistory = await readPriorHistory();
			expect(priorHistory).toHaveLength(1);
			expect((await automaticRequest(app, "prepare-automatic")).status).toBe(
				202,
			);
			if (workspace === "legacy") {
				// Restore the Desired recorded by a pre-emptyDir Worker. The real
				// Worker below applies it and verifies the resulting legacy claim.
				for (let attempt = 0; attempt < 8; attempt++) {
					await worker.tick();
					if (
						(await reader.readCurrentState(original.agentId))?.phase ===
						"closing"
					)
						break;
				}
				const previous = await reader.readCurrentState(original.agentId);
				expect(previous?.phase).toBe("closing");
				expect(previous?.candidate.deployment).toMatchObject({
					persistentVolume: null,
				});
				await db.unsafe(
					"update platform.workload_reconciliations set state=jsonb_set(state,'{candidate,deployment,persistentVolume}',$2::text::jsonb) where agent_id=$1",
					[
						original.agentId,
						JSON.stringify({
							name: `${name}-data`,
							mountPath: "/workspace",
							storageProfileRef: basePolicy.storageProfileRef,
							accessMode: "ReadWriteOnce",
							retention: "retain",
						}),
					],
				);
			}
			worker.start();
			const oldWorkload = await waitForPhase("ready");
			await waitForImage(target.expectedImageDigest);
			const originalVolume = await volume();
			if (workspace === "legacy")
				expect(originalVolume?.metadata?.uid).toBeTruthy();
			else expect(originalVolume).toBeNull();
			expect(oldWorkload.verified?.executionCapacity).toEqual(oldCapacity);
			await expect(submitTarget(oldWorkload)).rejects.toMatchObject({
				code: "RUNTIME_WORKLOAD_UNAVAILABLE",
			});
			if (state === "stopped") {
				await lifecycle("stop_agent");
				await waitForPhase("stopped");
				await vi.waitFor(async () => expect(await pod()).toBeNull(), {
					timeout: 8_000,
					interval: 25,
				});
				expect((await volume())?.metadata?.uid).toBe(
					originalVolume?.metadata?.uid,
				);
			}
			await worker.stop();
			worker = createPlatformWorkloadWorkerV1(workerOptions);
			worker.start();
			let activated = false;
			for (let i = 0; i < 40; i++) {
				const r = await automaticRequest(app, "activate-automatic");
				if (r.status === 202) {
					activated = true;
					break;
				}
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			expect(activated).toBe(true);
			let completed = false;
			for (let i = 0; i < 60; i++) {
				const r = await automaticRequest(app, "activate-automatic");
				if (
					r.status === 202 &&
					TemplatePublicationStatusV1Schema.parse(await r.json()).status ===
						"completed"
				) {
					completed = true;
					break;
				}
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			expect(completed).toBe(true);
			expect(await readPriorHistory()).toEqual(priorHistory);
			expect((await snapshot()).agent?.current_configuration_revision).toBe(
				"8",
			);
			if (state === "stopped") {
				await waitForPhase("stopped");
				expect(await pod()).toBeNull();
				await lifecycle("restart_agent");
			}
			await waitForImage(target.targetImageDigest);
			await vi.waitFor(
				async () => {
					const promoted = await reader.readCurrentState(original.agentId);
					expect.assert(promoted);
					expect(promoted.phase).toBe("ready");
					expect(promoted.verified?.executionCapacity).toEqual(targetCapacity);
					await expect(submitTarget(promoted)).resolves.toMatchObject({
						workerId: signing.workerId,
						baseUrl: `http://${name}.${targetPolicy.namespace}.svc:8080`,
					});
				},
				{ timeout: 8_000, interval: 25 },
			);
			expect((await volume())?.metadata?.uid).toBe(
				originalVolume?.metadata?.uid,
			);
			expect(await readPriorHistory()).toEqual(priorHistory);
			expect(await pod()).toMatchObject({
				spec: {
					volumes: expect.arrayContaining([
						workspace === "legacy" && state === "running"
							? {
									name: "data",
									persistentVolumeClaim: { claimName: `${name}-data` },
								}
							: { name: "data", emptyDir: {} },
					]),
				},
			});
		} finally {
			await worker.stop();
			await reader.close();
			await transaction.close();
			await app.close();
		}
	}
	it.each([
		["running", "legacy"],
		["stopped", "legacy"],
		["running", "emptyDir"],
		["stopped", "emptyDir"],
	] as const)(
		"publishes the new digest and dispatch capacity to a %s Agent with %s workspace and retains history",
		publishAndVerifyCapacity,
		35_000,
	);
	it("rebases a determinate configuration CAS refusal while retaining the original target history", async () => {
		const app = automaticApp();
		const outbox = createPostgresOutboxStore({
			databaseUrl: testDatabase.databaseUrl,
		});
		try {
			await automaticRequest(app, "prepare-automatic");
			await automaticRequest(app, "worker-ready", {
				schemaVersion: 1,
				catalogRevision: "catalog-2",
				templateId: target.templateId,
				targetImageDigest: target.targetImageDigest,
			});
			await automaticRequest(app, "activate-automatic");
			const lease = await outbox.claim({
				itemId: `publication-${automaticPublicationId}`,
				leaseOwner: "publisher-test",
				leaseDurationMs: 60_000,
			});
			expect(lease).not.toBeNull();
			let competing = true;
			registryHook = async () => {
				if (competing) {
					competing = false;
					const changed = {
						...structuredClone(original),
						revision: 8,
						channels: [],
						channelRevision: "channels_2",
					};
					await db.unsafe(
						"insert into platform.agent_configuration_revisions(agent_id,revision,runtime_revision,source_reference,configuration,created_at) values($1,8,7,$2,$3::text::jsonb,now())",
						[original.agentId, target.templateId, JSON.stringify(changed)],
					);
					await db.unsafe(
						"update platform.agents set current_configuration_revision=8 where id=$1",
						[original.agentId],
					);
				}
			};
			const request = {
				schemaVersion: 1,
				itemId: lease?.itemId,
				leaseOwner: lease?.leaseOwner,
				deliveryFence: String(lease?.deliveryFence),
			};
			const refused = await automaticRequest(app, "run-automatic", request);
			expect(refused.status).toBe(202);
			expect(await refused.json()).toMatchObject({
				status: "partial",
				counts: { rejected: 1 },
			});
			const resumed = await automaticRequest(app, "run-automatic", request);
			expect(resumed.status).toBe(202);
			expect(await resumed.json()).toMatchObject({
				status: "completed",
				counts: { applied: 1, rejected: 0 },
			});
			const attempts = await db.unsafe(
				"select attempt,status from platform.template_publication_targets order by attempt",
			);
			expect(attempts).toEqual([
				{ attempt: 1, status: "rejected" },
				{ attempt: 2, status: "applied" },
			]);
			const current = (await snapshot()).revisions.at(-1)
				?.configuration as typeof original;
			expect(current.revision).toBe(9);
			expect(current.channels).toEqual([]);
		} finally {
			await app.close();
			await outbox.close();
		}
	});
	it("contains one Agent policy refusal without rolling back another Agent", async () => {
		const blocked = {
			...structuredClone(original),
			agentId: "blocked-agent",
			source: {
				...original.source,
				allowedEnvironmentKeys: ["LOG_LEVEL", "OLD_SWITCH"],
			},
		};
		await db.unsafe(
			"insert into platform.agents(id,current_configuration_revision,authorization_revision) values('blocked-agent',7,'authorization_9')",
		);
		await db.unsafe(
			"insert into platform.agent_configuration_revisions(agent_id,revision,source_reference,configuration,created_at) values('blocked-agent',7,$1,$2::text::jsonb,now())",
			[target.templateId, JSON.stringify(blocked)],
		);
		const app = automaticApp();
		const outbox = createPostgresOutboxStore({
			databaseUrl: testDatabase.databaseUrl,
		});
		try {
			await automaticRequest(app, "prepare-automatic");
			await automaticRequest(app, "worker-ready", {
				schemaVersion: 1,
				catalogRevision: "catalog-2",
				templateId: target.templateId,
				targetImageDigest: target.targetImageDigest,
			});
			await automaticRequest(app, "activate-automatic");
			const lease = await outbox.claim({
				itemId: `publication-${automaticPublicationId}`,
				leaseOwner: "publisher-test",
				leaseDurationMs: 60_000,
			});
			const response = await automaticRequest(app, "run-automatic", {
				schemaVersion: 1,
				itemId: lease?.itemId,
				leaseOwner: lease?.leaseOwner,
				deliveryFence: String(lease?.deliveryFence),
			});
			expect(response.status).toBe(202);
			expect(await response.json()).toMatchObject({
				status: "partial",
				counts: { applied: 1, rejected: 1 },
			});
			const result = await db.unsafe(
				"select id,current_configuration_revision from platform.agents order by id",
			);
			expect(result).toEqual([
				{ id: original.agentId, current_configuration_revision: "8" },
				{ id: "blocked-agent", current_configuration_revision: "7" },
			]);
		} finally {
			await app.close();
			await outbox.close();
		}
	});
	it("selects the binding and signing key for each publication in the same release", async () => {
		const base = await automaticInput().loadBinding();
		const bindings = [
			base,
			{
				...base,
				publicationId: "second-publication",
				templateId: "second-template",
			},
		];
		const entries = bindings.map((binding) => ({
			binding,
			material: {
				publicationId: binding.publicationId,
				deploymentRef: binding.deploymentRef,
				principalRef: binding.servicePrincipalRef,
				issuer: "test-issuer",
				keyVersion: "test-1",
				key: randomBytes(32),
			},
		}));
		const app = createProductionSingleAgentTemplateReleaseAppV1({
			...input,
			automaticPublication: {
				loadBinding: async (id: string) => {
					const binding = bindings.find((item) => item.publicationId === id);
					if (!binding) throw new Error("unknown binding");
					return binding;
				},
				resolveAdministrator: automaticInput().resolveAdministrator,
				serviceAuthentication: {
					currentKey: async (id: string) => {
						const key = entries.find(
							({ binding }) => binding.publicationId === id,
						)?.material;
						if (!key) throw new Error("unknown key");
						return key;
					},
				},
			},
		});
		try {
			for (const { binding, material } of entries) {
				const path = `https://publication.test/internal/ops/standard-template-releases/${binding.publicationId}`;
				const prepared = await app.app.request(`${path}/prepare-automatic`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ schemaVersion: 1 }),
				});
				expect(prepared.status).toBe(202);
				const read = (key: Uint8Array) =>
					createTemplatePublicationServiceTransportV1({
						currentKey: async () => ({ ...material, key }),
						fetch: async (request) => app.app.fetch(request as Request),
					}).request(new Request(`${path}/status-automatic`));
				const other = entries.find((entry) => entry.binding !== binding);
				if (!other) throw new Error("Expected another publication");
				expect((await read(other.material.key)).status).toBe(403);
				const status = await read(material.key);
				expect(status.status).toBe(200);
				expect(await status.json()).toMatchObject({
					publicationId: binding.publicationId,
					status: "prepared",
				});
			}
		} finally {
			await app.close();
		}
	});
	// #5509 workflow Spec §10.3.3: the protected production deploy authorizes its deployed catalog.
	function deploymentPublication() {
		const facts = {
			schemaVersion: 1 as const,
			publicationId: automaticPublicationId,
			deploymentRef: "deployment-test",
			catalogRevision: "catalog-2",
			templateId: target.templateId,
			targetImageDigest: target.targetImageDigest,
			servicePrincipalRef: "deployment-publisher",
			authorizationRevision: "deployment-1",
			expiresAt: automaticExpiresAt,
			authority: "deployment" as const,
		};
		let mounted: unknown = facts;
		const material = {
			publicationId: automaticPublicationId,
			deploymentRef: "deployment-test",
			principalRef: "deployment-publisher",
			issuer: "deployment",
			keyVersion: "standing-1",
			key: randomBytes(32),
		};
		const reader = {
			...material,
			principalRef: "completion-reader",
			keyVersion: "reader-1",
			key: randomBytes(32),
		};
		const app = createProductionSingleAgentTemplateReleaseAppV1({
			...input,
			templates: input.templates.map(
				() => automaticTemplate as NonNullable<typeof automaticTemplate>,
			),
			automaticPublication: {
				loadBinding: async () => {
					if (mounted === undefined)
						throw new Error("TEMPLATE_PUBLICATION_CONFIGURATION_INVALID");
					return mounted;
				},
				resolveAdministrator: automaticInput().resolveAdministrator,
				serviceAuthentication: {
					currentKey: async () => material,
					completedStatusReader: async () => ({
						material: reader,
						expiresAt: automaticExpiresAt,
					}),
				},
			} as unknown as AutomaticTemplatePublicationInputV1,
		});
		const signed: Request[] = [];
		const send = (operation: string, body?: unknown, key = material) =>
			createTemplatePublicationServiceTransportV1({
				currentKey: async () => key,
				fetch: async (request) => {
					signed.push((request as Request).clone());
					return app.app.fetch(request as Request);
				},
			}).request(
				new Request(
					`https://publication.test/internal/ops/standard-template-releases/${automaticPublicationId}/${operation}`,
					operation === "status-automatic"
						? key === reader
							? {
									headers: {
										"x-platform-template-publication-completion": "1",
									},
								}
							: {}
						: {
								method: "POST",
								headers: { "content-type": "application/json" },
								body: JSON.stringify(body),
							},
				),
			);
		return {
			app,
			send,
			signed,
			material,
			reader,
			mount: (change: Record<string, unknown> | undefined) => {
				mounted = change === undefined ? undefined : { ...facts, ...change };
			},
			mountRaw: (binding: unknown) => {
				mounted = binding;
			},
		};
	}
	const deploymentRun = {
		schemaVersion: 1,
		deployment: {
			run: "47900000001",
			attempt: "1",
			approval: "skipped",
			version: "v0.1.26",
		},
	};
	const ready = {
		schemaVersion: 1,
		catalogRevision: "catalog-2",
		templateId: target.templateId,
		targetImageDigest: target.targetImageDigest,
	};
	it("#5509 AC-1 the deploy executor prepares and activates its catalog's publication without an administrator", async () => {
		automaticApprover = null;
		const { app, send } = deploymentPublication();
		try {
			const prepared = await send("prepare-automatic", deploymentRun);
			expect(prepared.status).toBe(202);
			expect(await prepared.json()).toMatchObject({
				publicationId: automaticPublicationId,
				status: "prepared",
			});
			// A lost response is confirmed under the same ID by a later run; the first run's facts stay.
			expect(
				(
					await send("prepare-automatic", {
						...deploymentRun,
						deployment: {
							...deploymentRun.deployment,
							run: "47900000002",
							attempt: "2",
						},
					})
				).status,
			).toBe(202);
			const [record] = await db.unsafe(
				"select binding,approved_by,deployment from platform.template_publications where id=$1",
				[automaticPublicationId],
			);
			expect(record?.approved_by).toBe("deployment-publisher");
			expect(record?.deployment).toEqual(deploymentRun.deployment);
			expect(record?.binding).toEqual({
				schemaVersion: 1,
				publicationId: automaticPublicationId,
				deploymentRef: "deployment-test",
				catalogRevision: "catalog-2",
				templateId: target.templateId,
				targetImageDigest: target.targetImageDigest,
				validationRef: automaticValidationRef,
				servicePrincipalRef: "deployment-publisher",
				authorizationRevision: "deployment-1",
				expiresAt: automaticExpiresAt,
				expectedPreviousPublicationId: null,
				operatorIds: [],
			});
			expect(
				await db.unsafe(
					"select actor_type,actor_id,details from platform.audit_events where action='standard_template.publication.prepared'",
				),
			).toEqual([
				{
					actor_type: "service",
					actor_id: "deployment-publisher",
					details: {
						authorizationRevision: "deployment-1",
						templateId: target.templateId,
						targetImageDigest: target.targetImageDigest,
						deployment: deploymentRun.deployment,
					},
				},
			]);
			expect((await send("worker-ready", ready)).status).toBe(202);
			const activated = await send("activate-automatic", {
				schemaVersion: 1,
			});
			expect(activated.status).toBe(202);
			expect(await activated.json()).toMatchObject({ status: "active" });
			expect((await send("status-automatic")).status).toBe(200);
		} finally {
			await app.close();
		}
	});
	it("#5509 AC-3 only the deploy executor's identity prepares a target of the deployed catalog", async () => {
		const { app, send, signed, material, mount, mountRaw } =
			deploymentPublication();
		const records = async () =>
			(await db.unsafe("select id from platform.template_publications")).length;
		try {
			// An administrator session cannot prepare it.
			expect(
				(await automaticRequest(app, "prepare-automatic")).status,
			).not.toBe(202);
			// Another key, missing run facts or a Plan approval are refused.
			expect(
				(
					await send("prepare-automatic", deploymentRun, {
						...material,
						key: randomBytes(32),
					})
				).status,
			).toBe(403);
			expect(
				(await send("prepare-automatic", { schemaVersion: 1 })).status,
			).toBe(400);
			expect(
				(
					await send("prepare-automatic", {
						...deploymentRun,
						deployment: { ...deploymentRun.deployment, approval: "plan" },
					})
				).status,
			).toBe(400);
			// A target this API does not serve as ready, or an expired or removed standing identity.
			mount({ targetImageDigest: digest("other-target") });
			expect((await send("prepare-automatic", deploymentRun)).status).toBe(409);
			mount({ expiresAt: new Date(Date.now() - 1_000).toISOString() });
			expect((await send("prepare-automatic", deploymentRun)).status).toBe(403);
			mount(undefined);
			expect((await send("prepare-automatic", deploymentRun)).status).not.toBe(
				202,
			);
			// A row-bound publication stays with its administrator.
			mountRaw(await automaticInput().loadBinding());
			expect((await send("prepare-automatic", deploymentRun)).status).toBe(403);
			expect(await records()).toBe(0);
			mount({});
			expect((await send("prepare-automatic", deploymentRun)).status).toBe(202);
			// A replayed signed request is refused.
			const replay = signed.at(-1);
			if (!replay) throw new Error("expected a signed request");
			expect((await app.app.fetch(replay)).status).toBe(403);
			// Changed deployed facts after preparation stop the publication.
			mount({ catalogRevision: "catalog-3" });
			expect((await send("worker-ready", ready)).status).toBe(403);
			mount({ servicePrincipalRef: "other-publisher" });
			expect((await send("status-automatic")).status).toBe(403);
			mount({});
			// An administrator session can neither read nor revoke it.
			expect(
				(
					await app.app.request(
						`/internal/ops/standard-template-releases/${automaticPublicationId}/status-automatic`,
					)
				).status,
			).toBe(403);
			expect(
				(
					await app.app.request(
						`/internal/ops/standard-template-releases/${automaticPublicationId}/revoke-automatic`,
						{
							method: "POST",
							headers: { "content-type": "application/json" },
							body: JSON.stringify({ schemaVersion: 1 }),
						},
					)
				).status,
			).toBe(403);
			expect((await send("worker-ready", ready)).status).toBe(202);
		} finally {
			await app.close();
		}
	});
	it("#5509 AC-3 a prepared publication stops when the standing authorization expires early or changes revision", async () => {
		const { app, send, mount, reader } = deploymentPublication();
		const past = new Date(Date.now() - 1_000).toISOString();
		const activate = () => send("activate-automatic", { schemaVersion: 1 });
		try {
			expect((await send("prepare-automatic", deploymentRun)).status).toBe(202);
			// The record keeps its own deadline; the standing identity now ends earlier.
			mount({ expiresAt: past });
			expect((await send("worker-ready", ready)).status).toBe(403);
			expect((await send("prepare-automatic", deploymentRun)).status).toBe(403);
			expect((await send("status-automatic")).status).toBe(403);
			// A new authorization revision does not carry over the record prepared under the old one.
			mount({ authorizationRevision: "deployment-2" });
			expect((await send("worker-ready", ready)).status).toBe(403);
			expect((await send("prepare-automatic", deploymentRun)).status).toBe(403);
			expect((await send("status-automatic")).status).toBe(403);
			// A shortened deadline that has not passed still authorizes the record.
			mount({ expiresAt: new Date(Date.now() + 120_000).toISOString() });
			expect((await send("worker-ready", ready)).status).toBe(202);
			mount({ expiresAt: past });
			expect((await activate()).status).toBe(403);
			mount({ authorizationRevision: "deployment-2" });
			expect((await activate()).status).toBe(403);
			const status = async () =>
				(
					await db.unsafe(
						"select status from platform.template_publications where id=$1",
						[automaticPublicationId],
					)
				)[0]?.status;
			expect(await status()).toBe("prepared");
			mount({});
			expect((await activate()).status).toBe(202);
			// After the execution window only the separate reader sees a completed summary.
			await db.unsafe(
				"update platform.template_publications set status='completed' where id=$1",
				[automaticPublicationId],
			);
			mount({ expiresAt: past });
			expect((await send("status-automatic", undefined, reader)).status).toBe(
				200,
			);
			mount({ expiresAt: past, authorizationRevision: "deployment-2" });
			expect((await send("status-automatic", undefined, reader)).status).toBe(
				403,
			);
		} finally {
			await app.close();
		}
	});
	it("requires separate current read authority for an expired completed publication", async () => {
		const original = await automaticInput().loadBinding();
		const expired = new Date(Date.now() - 60_000).toISOString();
		// This represents a publication after the original binding window has elapsed.
		let binding = { ...original, expiresAt: expired };
		const publisher = {
			publicationId: binding.publicationId,
			deploymentRef: binding.deploymentRef,
			principalRef: binding.servicePrincipalRef,
			issuer: "fixture",
			keyVersion: "pub-1",
			key: randomBytes(32),
		};
		const reader = {
			...publisher,
			principalRef: "completion-reader",
			keyVersion: "reader-1",
			key: randomBytes(32),
		};
		let grant = {
			material: reader,
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
		};
		const app = createProductionSingleAgentTemplateReleaseAppV1({
			...input,
			automaticPublication: {
				loadBinding: async () => binding,
				resolveAdministrator: automaticInput().resolveAdministrator,
				serviceAuthentication: {
					currentKey: async () => publisher,
					completedStatusReader: async () => grant,
				},
			},
		});
		const get = (key: typeof publisher, completion = true, query = "") =>
			createTemplatePublicationServiceTransportV1({
				currentKey: async () => key,
				fetch: async (request) => app.app.fetch(request as Request),
			}).request(
				new Request(
					`https://publication.test/internal/ops/standard-template-releases/${binding.publicationId}/status-automatic${query}`,
					{
						headers: completion
							? { "x-platform-template-publication-completion": "1" }
							: {},
					},
				),
			);
		try {
			await db.unsafe(
				"insert into platform.template_publications(id,template_id,binding,request_digest,approved_by,status) values($1,$2,$3::text::jsonb,$4,$5,'prepared')",
				[
					binding.publicationId,
					binding.templateId,
					JSON.stringify(binding),
					digest("fixture").slice(7),
					automaticApprover!.userId,
				],
			);
			expect((await get(reader)).status).toBe(403);
			await db.unsafe(
				"update platform.template_publications set status='completed' where id=$1",
				[binding.publicationId],
			);
			await db.unsafe(
				"insert into platform.template_publication_targets(id,publication_id,batch_ref,agent_id,target,status,configuration_revision) values($1,$2,$3,$4,'{}'::jsonb,'applied',2)",
				[
					"target-" + "a".repeat(64),
					binding.publicationId,
					"private-batch",
					target.agentId,
				],
			);
			expect((await get(publisher, false)).status).toBe(403);
			expect((await get(publisher)).status).toBe(403);
			expect((await get(reader, false)).status).toBe(403);
			expect(
				(await get(reader, true, "?cursor=target-" + "a".repeat(64))).status,
			).toBe(403);
			const attemptedActivation =
				await createTemplatePublicationServiceTransportV1({
					currentKey: async () => reader,
					fetch: async (request) => app.app.fetch(request as Request),
				}).request(
					new Request(
						`https://publication.test/internal/ops/standard-template-releases/${binding.publicationId}/activate-automatic`,
						{
							method: "POST",
							headers: {
								"x-platform-template-publication-completion": "1",
								"content-type": "application/json",
							},
							body: JSON.stringify({ schemaVersion: 1 }),
						},
					),
				);
			expect(attemptedActivation.status).toBe(403);
			const summary = await get(reader);
			expect(summary.status).toBe(200);
			expect(await summary.json()).toEqual({
				schemaVersion: 1,
				publicationId: binding.publicationId,
				status: "completed",
				counts: { pending: 0, unknown: 0, applied: 1, rejected: 0 },
				targets: [],
				nextCursor: null,
			});
			binding = { ...binding, validationRef: "changed" };
			expect((await get(reader)).status).toBe(403);
			binding = { ...binding, validationRef: original.validationRef };
			grant = { ...grant, expiresAt: expired };
			expect((await get(reader)).status).toBe(403);
			grant = {
				material: { ...reader, key: publisher.key },
				expiresAt: new Date(Date.now() + 60_000).toISOString(),
			};
			expect((await get(grant.material)).status).toBe(403);
			grant = { ...grant, material: reader };
			automaticApprover = null;
			expect((await get(reader)).status).toBe(403);
		} finally {
			await app.close();
		}
	});
	it("authenticates the actual signed service request and rejects nonce replay or body tampering", async () => {
		const material = {
			issuer: "test-publisher-issuer",
			keyVersion: "key-1",
			principalRef: "template-publisher",
			deploymentRef: "deployment-test",
			publicationId: automaticPublicationId,
			key: randomBytes(32),
		};
		const app = createProductionSingleAgentTemplateReleaseAppV1({
			...input,
			templates: input.templates.map(
				() => automaticTemplate as NonNullable<typeof automaticTemplate>,
			),
			automaticPublication: {
				loadBinding: automaticInput().loadBinding,
				resolveAdministrator: automaticInput().resolveAdministrator,
				serviceAuthentication: { currentKey: async () => material },
			},
		});
		let saved: Request | undefined;
		const transport = createTemplatePublicationServiceTransportV1({
			currentKey: async () => material,
			fetch: async (request) => {
				saved = (request as Request).clone();
				return app.app.fetch(request as Request);
			},
		});
		try {
			expect((await automaticRequest(app, "prepare-automatic")).status).toBe(
				202,
			);
			const ready = new Request(
				`https://publication.test/internal/ops/standard-template-releases/${automaticPublicationId}/worker-ready`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						schemaVersion: 1,
						catalogRevision: "catalog-2",
						templateId: target.templateId,
						targetImageDigest: target.targetImageDigest,
					}),
				},
			);
			expect((await transport.request(ready)).status).toBe(202);
			expect(saved).toBeDefined();
			if (!saved) throw new Error("signed request was not captured");
			const replay = await app.app.fetch(saved.clone());
			expect(replay.status).toBe(403);
			const tampered = new Request(saved.url, {
				method: "POST",
				headers: saved.headers,
				body: JSON.stringify({
					schemaVersion: 1,
					privateCanary: "synthetic-private-body-canary",
				}),
			});
			const denied = await app.app.fetch(tampered);
			expect(denied.status).toBe(403);
			expect(await denied.text()).not.toContain(
				"synthetic-private-body-canary",
			);
			const [nonces] = await db.unsafe(
				"select count(*)::int as count from platform.template_publication_nonces",
			);
			expect(nonces?.count).toBe(1);
		} finally {
			await app.close();
		}
	});
	it("closes a revoked publication before dispatch and keeps the original target untouched", async () => {
		const app = automaticApp();
		const outbox = createPostgresOutboxStore({
			databaseUrl: testDatabase.databaseUrl,
		});
		try {
			await automaticRequest(app, "prepare-automatic");
			await automaticRequest(app, "worker-ready", {
				schemaVersion: 1,
				catalogRevision: "catalog-2",
				templateId: target.templateId,
				targetImageDigest: target.targetImageDigest,
			});
			await automaticRequest(app, "activate-automatic");
			const lease = await outbox.claim({
				itemId: `publication-${automaticPublicationId}`,
				leaseOwner: "publisher-test",
				leaseDurationMs: 60_000,
			});
			expect((await automaticRequest(app, "revoke-automatic")).status).toBe(
				202,
			);
			const response = await automaticRequest(app, "run-automatic", {
				schemaVersion: 1,
				itemId: lease?.itemId,
				leaseOwner: lease?.leaseOwner,
				deliveryFence: String(lease?.deliveryFence),
			});
			expect(response.status).toBe(403);
			expect((await snapshot()).agent?.current_configuration_revision).toBe(
				"7",
			);
			expect((await snapshot()).keys).toHaveLength(0);
		} finally {
			await app.close();
			await outbox.close();
		}
	});
	it("fences an older writer that tries to commit an old digest after catalog activation", async () => {
		const app = automaticApp();
		try {
			await automaticRequest(app, "prepare-automatic");
			await automaticRequest(app, "worker-ready", {
				schemaVersion: 1,
				catalogRevision: "catalog-2",
				templateId: target.templateId,
				targetImageDigest: target.targetImageDigest,
			});
			await automaticRequest(app, "activate-automatic");
			const legacy = { ...structuredClone(original), revision: 8 };
			await expect(
				db.unsafe(
					"insert into platform.agent_configuration_revisions(agent_id,revision,source_reference,configuration,created_at) values($1,8,$2,$3::text::jsonb,now())",
					[original.agentId, target.templateId, JSON.stringify(legacy)],
				),
			).rejects.toMatchObject({ code: "23514" });
			expect((await snapshot()).agent?.current_configuration_revision).toBe(
				"7",
			);
		} finally {
			await app.close();
		}
	});
	it.each(["principalRef", "deploymentRef", "keyVersion"] as const)(
		"rejects a signed request with the wrong %s",
		async (field) => {
			const material = {
				issuer: "test-issuer",
				keyVersion: "key-1",
				principalRef: "template-publisher",
				deploymentRef: "deployment-test",
				publicationId: automaticPublicationId,
				key: randomBytes(32),
			};
			const app = createProductionSingleAgentTemplateReleaseAppV1({
				...input,
				templates: input.templates.map(
					() => automaticTemplate as NonNullable<typeof automaticTemplate>,
				),
				automaticPublication: {
					loadBinding: automaticInput().loadBinding,
					resolveAdministrator: automaticInput().resolveAdministrator,
					serviceAuthentication: { currentKey: async () => material },
				},
			});
			const transport = createTemplatePublicationServiceTransportV1({
				currentKey: async () => ({ ...material, [field]: "wrong-binding" }),
				fetch: async (request) => app.app.fetch(request as Request),
			});
			try {
				await automaticRequest(app, "prepare-automatic");
				const response = await transport.request(
					new Request(
						`https://publication.test/internal/ops/standard-template-releases/${automaticPublicationId}/worker-ready`,
						{
							method: "POST",
							headers: { "content-type": "application/json" },
							body: JSON.stringify({
								schemaVersion: 1,
								catalogRevision: "catalog-2",
								templateId: target.templateId,
								targetImageDigest: target.targetImageDigest,
							}),
						},
					),
				);
				expect(response.status).toBe(403);
				expect(await response.json()).toEqual({
					schemaVersion: 1,
					code: "TEMPLATE_PUBLICATION_UNAVAILABLE",
				});
				expect((await snapshot()).agent?.current_configuration_revision).toBe(
					"7",
				);
			} finally {
				await app.close();
			}
		},
	);
	it("publishes as a bound non-Owner admin and replays once after closing all assembly clients", async () => {
		const response = await apply();
		expect(response.status).toBe(202);
		const accepted = await response.json();
		expect(accepted).toEqual({
			schemaVersion: 1,
			agentId: original.agentId,
			configurationRevision: 8,
			changedFields: ["source"],
		});
		expect(seenRequests.length).toBeGreaterThanOrEqual(4);
		expect(new Set(seenRequests).size).toBe(1);
		const result = await snapshot();
		expect(result.agent).toEqual({
			current_configuration_revision: "8",
			authorization_revision: "authorization_9",
		});
		expect(result.revisions).toHaveLength(2);
		expect(result.outbox).toHaveLength(1);
		expect(result.audit).toHaveLength(1);
		expect(result.keys).toHaveLength(1);
		expect(result.owners).toEqual([{ owner_id: "owner_01" }]);
		expect(result.audit[0]).toMatchObject({
			actor_id: administrator.userId,
			action: "agent.configuration.revised",
		});
		const next = result.revisions[1]?.configuration as typeof original;
		expect({
			...next,
			source: original.source,
			revision: original.revision,
		}).toEqual(original);
		expect(next.source.imageDigest).toBe(target.targetImageDigest);
		await stop();
		await start();
		expect(await (await apply()).json()).toEqual(accepted);
		expect(await snapshot()).toEqual(result);
		operators = [];
		expect((await apply()).status).toBe(404);
		expect(await snapshot()).toEqual(result);
	});
	it("exposes additive V2 fan-out results while preserving the V1 route", async () => {
		const response = await fetch(
			`${origin}/internal/ops/standard-template-releases/${target.releaseId}/apply-all`,
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					"Idempotency-Key": "upgrade_all_key",
				},
				body: JSON.stringify({ schemaVersion: 2 }),
			},
		);
		expect(response.status).toBe(202);
		expect(await response.json()).toEqual({
			schemaVersion: 2,
			releaseId: target.releaseId,
			templateId: target.templateId,
			status: "completed",
			targets: [
				{
					agentId: target.agentId,
					status: "applied",
					configurationRevision: 8,
					errorCode: null,
					compatibility: {
						status: "unknown",
						agentId: target.agentId,
						configurationRevision: 8,
						targetImageDigest: target.targetImageDigest,
						reasonCode: "target_metadata_missing",
					},
				},
			],
		});
		expect((await apply()).status).toBe(409);
	});
	it.each(["anonymous", "disabled", "employee", "owner", "unbound_admin"])(
		"rejects %s before writing",
		async (mode) => {
			actor =
				mode === "anonymous"
					? null
					: mode === "disabled"
						? { ...administrator, accountStatus: "disabled" }
						: mode === "employee" || mode === "owner"
							? {
									...administrator,
									userId: mode === "owner" ? "owner_01" : "employee",
									roles: ["employee"],
								}
							: administrator;
			if (mode === "unbound_admin") operators = [];
			expect((await apply()).status).toBe(
				mode === "anonymous" ? 401 : mode === "disabled" ? 403 : 404,
			);
			const result = await snapshot();
			expect(result.revisions).toHaveLength(1);
			expect(result.outbox).toHaveLength(0);
		},
	);
	it.each([
		{ actorId: "administrator" },
		{ role: "system_admin" },
		{ agentId: "other" },
		{ source: { kind: "standard" } },
		{ modelConfiguration: {} },
		{ environment: [] },
		{ secrets: [] },
		{ coOwnerIds: [] },
		{ intent: "standard_template.release_to_agent" },
	])("rejects extra caller-controlled fields %j", async (extra) => {
		expect((await apply({ schemaVersion: 1, ...extra })).status).toBe(400);
		expect((await snapshot()).revisions).toHaveLength(1);
	});
	it("rejects unknown release, target drift and ordinary route access", async () => {
		expect(
			(
				await apply(
					{ schemaVersion: 1 },
					"key",
					"/internal/ops/standard-template-releases/other/apply",
				)
			).status,
		).toBe(404);
		bindingTarget = { ...target, agentId: "other" };
		expect((await apply()).status).toBe(404);
		expect(
			(
				await fetch(
					`${origin}/api/v2/agents/${original.agentId}/configuration`,
					{ method: "PUT" },
				)
			).status,
		).toBe(404);
	});
	it.each(["revoked", "disabled", "identity_revision"])(
		"rejects %s while waiting for Registry",
		async (mode) => {
			registryHook = async () => {
				if (mode === "revoked") operators = [];
				else
					actor = {
						...administrator,
						...(mode === "disabled"
							? { accountStatus: "disabled" as const }
							: { authorizationRevision: "identity_2" }),
					};
			};
			expect((await apply()).status).toBe(404);
			expect((await snapshot()).revisions).toHaveLength(1);
		},
	);
	it.each(["unavailable", "wrong_manifest", "denied"] as const)(
		"rejects Registry %s",
		async (mode) => {
			registryMode = mode;
			expect([409, 503]).toContain((await apply()).status);
			expect((await snapshot()).outbox).toHaveLength(0);
		},
	);
	it("rejects different deployment release content with the same actor/key after restart", async () => {
		expect((await apply()).status).toBe(202);
		const prior = await snapshot();
		const changed = { ...target, releaseId: "release_other" };
		await stop();
		bindingTarget = changed;
		await start({ target: changed });
		try {
			expect(
				(
					await apply(
						{ schemaVersion: 1 },
						"release_key",
						"/internal/ops/standard-template-releases/release_other/apply",
					)
				).status,
			).toBe(409);
			expect(await snapshot()).toEqual(prior);
		} finally {
			await stop();
			bindingTarget = target;
			await start();
		}
	});
	it("does not expose another operator's replay or create a second revision with a fresh key", async () => {
		expect((await apply()).status).toBe(202);
		const previous = await snapshot();
		expect((await apply({ schemaVersion: 1 }, "different_key")).status).toBe(
			409,
		);
		actor = { ...administrator, userId: "second_operator" };
		operators = [administrator.userId, "second_operator"];
		expect((await apply()).status).toBe(409);
		expect(await snapshot()).toEqual(previous);
	});
	it("rejects malformed JSON, wrong version and query-supplied targeting", async () => {
		const malformed = await fetch(
			`${origin}/internal/ops/standard-template-releases/${target.releaseId}/apply`,
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					"Idempotency-Key": "malformed",
				},
				body: "{",
			},
		);
		expect(malformed.status).toBe(400);
		expect((await apply({ schemaVersion: 2 })).status).toBe(400);
		expect(
			(
				await apply(
					{ schemaVersion: 1 },
					"query",
					`/internal/ops/standard-template-releases/${target.releaseId}/apply?agentId=other`,
				)
			).status,
		).toBe(400);
		expect((await snapshot()).keys).toHaveLength(0);
	});
	it("rejects Agent authorization competition before commit", async () => {
		registryHook = async () => {
			registryHook = async () => {};
			await db.unsafe(
				"update platform.agents set authorization_revision='authorization_10' where id=$1",
				[original.agentId],
			);
		};
		expect((await apply()).status).toBe(409);
		expect((await snapshot()).keys).toHaveLength(0);
	});
	it("detects config competition with Store CAS after Registry waits", async () => {
		registryHook = async () => {
			registryHook = async () => {};
			await db.unsafe(
				"insert into platform.agent_configuration_revisions(agent_id,revision,source_reference,created_at,configuration) values($1,8,$2,now(),$3::text::jsonb)",
				[
					original.agentId,
					target.templateId,
					JSON.stringify({ ...original, revision: 8 }),
				],
			);
			await db.unsafe(
				"update platform.agents set current_configuration_revision=8 where id=$1",
				[original.agentId],
			);
		};
		expect((await apply()).status).toBe(409);
		const result = await snapshot();
		expect(result.revisions).toHaveLength(2);
		expect(result.keys).toHaveLength(0);
		expect(result.outbox).toHaveLength(0);
	});
	it("rolls back configuration, idempotency, audit and outbox together on failure", async () => {
		await db.unsafe(
			"create function platform.fail_release_outbox() returns trigger language plpgsql as $$ begin raise exception 'injected release failure'; end $$",
		);
		await db.unsafe(
			"create trigger fail_release_outbox before insert on platform.outbox_items for each row execute function platform.fail_release_outbox()",
		);
		try {
			expect((await apply()).status).toBe(503);
			const result = await snapshot();
			expect(result.revisions).toHaveLength(1);
			expect(result.keys).toHaveLength(0);
			expect(result.audit).toHaveLength(0);
			expect(result.outbox).toHaveLength(0);
		} finally {
			await db.unsafe(
				"drop trigger fail_release_outbox on platform.outbox_items",
			);
			await db.unsafe("drop function platform.fail_release_outbox()");
		}
	});
	it("keeps ordinary persisted Owner authority unavailable to non-Owner administrators", async () => {
		const query = new PostgresAgentConfigurationQueryV1({
			databaseUrl: testDatabase.databaseUrl,
		});
		try {
			expect(
				await query.readAuthority({
					agentId: original.agentId,
					actorId: administrator.userId,
					organizationIds: [],
					isAdministrator: true,
				}),
			).toEqual({ outcome: "unavailable" });
			expect(
				await query.readStandardTemplateReleaseAuthority({
					agentId: original.agentId,
					templateId: "wrong",
				}),
			).toEqual({ outcome: "unavailable" });
		} finally {
			await query.close();
		}
	});
});
vi.setConfig({ testTimeout: 30_000 });
