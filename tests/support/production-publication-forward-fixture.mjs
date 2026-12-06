// Isolated command boundary for the real production CLI. Kubernetes, GitHub
// and Helm storage are synthetic. Admission, signatures and publication/outbox
// mutations go through the shipping API and Store against the owned test DB.
import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const rootPath = new URL("../../", import.meta.url);
const chart = fileURLToPath(new URL("deploy/ack/chart", rootPath));
const asFile = (path) => fileURLToPath(new URL(path, rootPath));
const modelCatalog = () =>
	import("../../packages/model-catalog/dist/index.mjs");
const platformStore = () =>
	import("../../packages/platform-store/dist/index.mjs");
const database = () =>
	import("../../packages/platform-store/src/postgres-test.ts");
const api = () => import("../../apps/platform-api/dist/index.mjs");
const digest = (value) => createHash("sha256").update(value).digest("hex");
const imageConfig = JSON.stringify({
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
const imageConfigDigest = `sha256:${digest(imageConfig)}`;
const imageManifest = JSON.stringify({
	schemaVersion: 2,
	mediaType: "application/vnd.oci.image.manifest.v1+json",
	config: {
		mediaType: "application/vnd.oci.image.config.v1+json",
		digest: imageConfigDigest,
		size: Buffer.byteLength(imageConfig),
	},
	layers: [],
});
export const forwardWorkerImageDigest = `sha256:${digest(imageManifest)}`;
const previousCodexDigest = `sha256:${"b".repeat(64)}`;
const b64 = (value) => Buffer.from(value).toString("base64");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const write = (file, value) => writeFileSync(file, JSON.stringify(value));
// This fixture is also preloaded by child CLI processes. Most fixture
// commands only read JSON and need neither the YAML parser nor archive code.
async function docs(manifest) {
	const { parseAllDocuments } = await import("yaml");
	return parseAllDocuments(manifest)
		.map((doc) => doc.toJSON())
		.filter(Boolean);
}
const templates = ["claude", "codex", "opencode", "pi"];
const baseRevision = 113;
const nextRevision = baseRevision + 1;
const publishedAt = "2026-01-01T00:05:00Z";
const installedAt = "2026-01-01T00:10:00Z";
const prepareCommit = "8".repeat(40);
const directoryMigrationRole = "fixture_directory_migration";
const directoryRuntimeRole = "fixture_directory_runtime";
const directoryGrants = [
	"GRANT USAGE ON SCHEMA enterprise_directory TO " + directoryRuntimeRole,
	"GRANT SELECT, INSERT ON TABLE enterprise_directory.snapshots TO " +
		directoryRuntimeRole,
	"GRANT USAGE ON SEQUENCE enterprise_directory.scan_generation TO " +
		directoryRuntimeRole,
];
const administrator = {
	schemaVersion: 1,
	userId: "fixture-admin",
	displayName: "Fixture admin",
	accountStatus: "active",
	roles: ["system_admin"],
	organizationIds: [],
	authorizationRevision: "fixture-id-v1",
};
const origin = "https://agent-infra-template-publication.agent-infra.svc:4443";
const authorityAdapter = new URL(
	"../../deploy/ack/chart/files/template-publication.mjs",
	import.meta.url,
);
const requestPath = (id, command) =>
	`/internal/ops/standard-template-releases/${id}/${command}`;
const operationId = (id) => `publication-${id}`;

function render(helm, values, noHooks = false) {
	return execFileSync(
		helm,
		[
			"template",
			"agent-infra",
			chart,
			"-n",
			"agent-infra",
			"--is-upgrade",
			"--kube-version",
			"1.36.0",
			...(noHooks ? ["--no-hooks"] : []),
			"-f",
			"-",
		],
		{
			input: JSON.stringify(values),
			encoding: "utf8",
			maxBuffer: 24 * 1024 * 1024,
		},
	);
}

function writeArtifact(root, source, id, run, filename, receipt) {
	const folder = join(root, `forward-artifact-${id}`);
	mkdirSync(folder);
	write(join(folder, "deploy-receipt.json"), receipt);
	const zip = join(root, `${id}.zip`);
	execFileSync("zip", ["-q", "-j", zip, join(folder, "deploy-receipt.json")]);
	const bytes = readFileSync(zip);
	return {
		id,
		name: filename,
		expired: false,
		size_in_bytes: bytes.length,
		digest: `sha256:${digest(bytes)}`,
		workflow_run: { ...source, id: run },
	};
}

export async function createForwardFixture(
	root,
	testDatabase,
	withAgent = false,
) {
	const baselineFile = join(root, "initial-values.json");
	const beforeAdmin = read(baselineFile);
	const f = read(join(root, "publication-fixture.json"));
	const selected = beforeAdmin.automaticTemplatePublication.publicationIds;
	const oldCodex = selected.codex;
	const newCodex = f.admin.declaration.newCodexId;
	const actualPrior =
		f.before.config.automaticTemplatePublication.publicationIds;
	const { adoptTemplateValidationV2, standardTemplateReadinessV1 } =
		await modelCatalog();
	const {
		PostgresTemplatePublicationsV1,
		createPostgresOutboxStore,
		migratePlatformDatabase,
	} = await platformStore();
	await migratePlatformDatabase({ databaseUrl: testDatabase.databaseUrl });
	const store = new PostgresTemplatePublicationsV1(testDatabase);
	const outbox = createPostgresOutboxStore(testDatabase);
	const sql = (await database()).openPostgresTestClient(testDatabase);
	await sql.begin(async (tx) => {
		await tx`create table fixture_forward_migration_history (
			ledger text, created_at integer, hash text, primary key (ledger, created_at)
		)`;
		for (const ledger of ["platform", "enterprise-directory"])
			await tx`insert into fixture_forward_migration_history values
				(${ledger}, 1, ${"1".repeat(64)}), (${ledger}, 10, ${digest("SELECT 1;\n")})`;
		await tx.unsafe("CREATE ROLE " + directoryMigrationRole);
		await tx.unsafe("CREATE ROLE " + directoryRuntimeRole);
		await tx.unsafe(
			"GRANT CREATE ON DATABASE platform_test TO " + directoryMigrationRole,
		);
		await tx.unsafe("SET LOCAL ROLE " + directoryMigrationRole);
		for (const migration of ["0000_snapshot", "0001_scan_generation"]) {
			await tx
				.unsafe(
					readFileSync(
						asFile("migrations/enterprise-directory/" + migration + ".sql"),
						"utf8",
					),
				)
				.simple();
		}
		for (const grant of directoryGrants) await tx.unsafe(grant);
	});
	const deploymentRef = "forward-fixture-installation";
	const appSource = beforeAdmin.deploymentRelease.source.sha;
	const now = Date.now();
	const validationContext = {
		sourceCommit: appSource,
		clusterUid: "fixture-cluster",
		namespace: "agent-infra",
		namespaceUid: "fixture-namespace",
		installationId: deploymentRef,
	};
	const registrations = templates.map((templateId) => {
		const imageDigest =
			beforeAdmin.deploymentRelease.manifests["templates-amd64"].images[
				templateId
			].digest;
		const driver = templateId === "opencode" ? "acp" : templateId;
		const configurationRevision = `catalog-v22-${templateId}`;
		const modelBinding = {
			driver,
			imageDigest,
			imageRepository: `registry.test/catalog/${templateId}`,
			templateId,
			protocol:
				templateId === "codex"
					? "openai-responses-v1"
					: "anthropic-messages-v1",
			...(templateId === "codex" && { transport: "paseo-sdk-pod" }),
		};
		const validation = adoptTemplateValidationV2({
			candidate: {
				schemaVersion: 1,
				templateId,
				sourceCommit: appSource,
				imageDigest,
				driver,
				configurationRevision,
				status: "passed",
				evidenceKind: "real-runtime-model",
				executionId: `synthetic-run-${templateId}`,
				modelId: "synthetic-model",
				validatedAt: now - 1000,
				validUntil: now + 600_000,
			},
			context: validationContext,
			adoptedAt: now,
			candidateFileSha256: "b".repeat(64),
			preflightFileSha256: "c".repeat(64),
		});
		return {
			templateId,
			imageDigest,
			modelBinding,
			configurationRevision,
			validationContext,
			validation,
		};
	});
	function admittedRef(row, modelBinding = row.modelBinding) {
		// Independent from the deploy planner and Pod reader. The real API
		// activation below also recomputes and enforces the admission reference.
		const verdict = standardTemplateReadinessV1({
			...row,
			binding: modelBinding,
			now,
		});
		assert.equal(verdict.state, "ready", row.templateId);
		const { templateId, imageDigest, configurationRevision } = row;
		return `template-${digest(JSON.stringify({ registration: { templateId, imageDigest, modelBinding, configurationRevision }, validation: verdict.revision }))}`;
	}
	const records = [];
	const makeBinding = (
		row,
		publicationId,
		expectedPreviousPublicationId,
		validationRef,
	) => ({
		schemaVersion: 1,
		publicationId,
		deploymentRef,
		catalogRevision: row.configurationRevision,
		templateId: row.templateId,
		targetImageDigest: row.imageDigest,
		validationRef,
		servicePrincipalRef: "fixture-publisher",
		authorizationRevision: "fixture-authority",
		expiresAt: new Date(now + 30 * 60_000).toISOString(),
		expectedPreviousPublicationId,
		operatorIds: [administrator.userId],
	});
	const bind = (binding) => {
		records.push({
			binding,
			issuer: "fixture-issuer",
			keyVersion: "fixture-v1",
			keyBase64: Buffer.alloc(32, records.length + 1).toString("base64"),
		});
	};
	const complete = async (binding) => {
		const itemId = operationId(binding.publicationId);
		const owned = await outbox.claim({
			itemId,
			leaseOwner: "fixture-initial",
			leaseDurationMs: 30_000,
		});
		assert.ok(owned);
		const delivery = {
			schemaVersion: 1,
			itemId,
			leaseOwner: "fixture-initial",
			deliveryFence: String(owned.deliveryFence),
		};
		assert.equal((await store.finish(binding, delivery)).status, "completed");
		await outbox.markSucceeded({
			itemId,
			leaseOwner: delivery.leaseOwner,
			deliveryFence: owned.deliveryFence,
		});
	};
	try {
		for (const row of registrations) {
			const prior = makeBinding(
				{
					...row,
					configurationRevision: "catalog-v20",
					...(withAgent &&
						row.templateId === "codex" && { imageDigest: previousCodexDigest }),
				},
				actualPrior[row.templateId],
				null,
				admittedRef(row),
			);
			await store.prepare(prior, administrator.userId);
			await store.ready(prior);
			await store.activate(prior);
			await complete(prior);
		}
		const before =
			await sql`select template_id,publication_id from platform.template_publication_catalog`;
		assert.deepEqual(
			Object.fromEntries(
				before.map((row) => [row.template_id, row.publication_id]),
			),
			actualPrior,
		);
		for (const row of registrations) {
			const oldRef =
				row.templateId === "codex"
					? admittedRef(
							row,
							Object.fromEntries(
								Object.entries(row.modelBinding).filter(
									([key]) => key !== "transport",
								),
							),
						)
					: admittedRef(row);
			const binding = makeBinding(
				row,
				selected[row.templateId],
				actualPrior[row.templateId],
				oldRef,
			);
			bind(binding);
			await store.prepare(binding, administrator.userId);
			await store.ready(binding);
			if (row.templateId === "claude") {
				await store.activate(binding);
				await complete(binding);
			}
			if (row.templateId === "codex") {
				const next = makeBinding(
					row,
					newCodex,
					actualPrior.codex,
					admittedRef(row),
				);
				bind(next);
				await store.prepare(next, administrator.userId);
			}
		}

		if (withAgent) {
			const agent = {
				schemaVersion: 2,
				agentId: "fixture-agent",
				revision: 1,
				source: {
					kind: "standard",
					templateId: "codex",
					imageDigest: previousCodexDigest,
					admissionRevision: "fixture-old-image",
					allowedEnvironmentKeys: [],
					allowedSecretKeys: [],
					platformManagedKeys: [],
					connectionEnabled: true,
				},
				modelConfiguration: {
					catalogRevision: "fixture-model-catalog",
					options: [
						{
							optionId: "fixture-option",
							endpointId: "fixture-endpoint",
							modelId: "fixture-model",
							reasoningLevels: ["low"],
							credential: {
								secretId: "fixture-model-binding",
								version: 1,
								isSet: true,
							},
						},
					],
					defaultOptionId: "fixture-option",
					defaultReasoningLevel: "low",
				},
				environment: [],
				secrets: [],
				channels: [],
				channelRevision: "fixture-channels",
			};
			await sql.begin(async (tx) => {
				await tx`insert into platform.agents(id,current_configuration_revision,authorization_revision)
					values(${agent.agentId},${agent.revision},'fixture-agent-authorization')`;
				await tx`insert into platform.agent_applications(id,agent_id,applicant_id,name,description,status,trace_id,request_id,submitted_at,management_revision,approval_revision,service_availability,desired_state,workload_revision,fence)
					values('fixture-application',${agent.agentId},'fixture-owner','Agent','Synthetic','available','fixture-trace','fixture-request',now(),11,1,'ready','running',1,1)`;
				await tx`insert into platform.agent_configuration_revisions(agent_id,revision,source_reference,created_at,configuration)
					values(${agent.agentId},${agent.revision},'codex',now(),${JSON.stringify(agent)}::text::jsonb)`;
				await tx`insert into platform.agent_owners(agent_id,owner_id,created_at) values(${agent.agentId},'fixture-owner',now())`;
			});
		}

		const snapshot = async (binding) => {
			const { publicationId, validationRef } = binding;
			const fingerprint = await store.binding(publicationId);
			const [row] =
				await sql`select p.worker_ready as "workerReady",p.request_digest as "requestDigest",c.publication_id as "catalogId",
				c.revision::text as "catalogRevision" from platform.template_publications p
				join platform.template_publication_catalog c on p.template_id=c.template_id where p.id=${publicationId}`;
			return {
				publicationId,
				status: fingerprint.status,
				bindingSha256: digest(JSON.stringify(binding)),
				validationRef,
				...row,
				activations: Number(fingerprint.status === "completed"),
				preparations: 1,
				outbox: Number(fingerprint.status === "completed"),
			};
		};
		const originals = await Promise.all(
			templates.map((templateId) =>
				snapshot(
					records.find(
						(row) => row.binding.publicationId === selected[templateId],
					).binding,
				),
			),
		);
		const candidate = await snapshot(
			records.find((row) => row.binding.publicationId === newCodex).binding,
		);
		const { pack, unpack } = await import(
			"../../deploy/ack/preflight-results.ts"
		);
		const archive = unpack(beforeAdmin.deploymentPreflightResults)[0];
		for (const row of registrations) {
			const name = `template-validation-${row.templateId}.json`;
			const encoded = b64(JSON.stringify(row.validation));
			archive.files[`api/${name}`] = encoded;
			beforeAdmin.configuration.api[name] = encoded;
		}
		beforeAdmin.deploymentPreflightResults = pack(archive, []);
		const mountedModule = `export const apiInput = { templates: ${JSON.stringify(registrations)}.map(row => ({
			...row, loadValidation: async () => row.validation, allowedEnvironmentKeys: [], allowedSecretKeys: [],
			platformManagedKeys: [], connectionEnabled: false, imageReference: row.modelBinding.imageRepository + "@" + row.imageDigest,
		})) };`;
		beforeAdmin.configuration = {
			...beforeAdmin.configuration,
			enabled: true,
			api: {
				...beforeAdmin.configuration.api,
				"configuration.mjs": b64(mountedModule),
			},
			worker: {
				...beforeAdmin.configuration.worker,
				"configuration.mjs": b64("export const fixture = true;"),
				"template-publication.mjs": b64(readFileSync(authorityAdapter)),
			},
		};
		beforeAdmin.migrations = { enabled: true };
		beforeAdmin.directory = { runtimeDatabaseRole: directoryRuntimeRole };
		beforeAdmin.chartSecrets = {
			enabled: true,
			items: {
				"agent-infra-directory-migration-db": {
					data: {
						url: b64(
							"postgresql://" +
								directoryMigrationRole +
								":fixture@agent-infra-postgres/agent_infra_directory",
						),
					},
				},
			},
		};
		beforeAdmin.quota = { enabled: false };
		beforeAdmin.agentVersion = beforeAdmin.deploymentRelease.version;
		beforeAdmin.skillHub = {
			enabled: true,
			scannerImage: beforeAdmin.images.api,
			objectStorage: { enabled: true },
		};
		beforeAdmin.publicOrigin = "https://synthetic.example.test";
		beforeAdmin.ingress = {
			enabled: true,
			host: "synthetic.example.test",
			className: "fixture-nginx",
			tlsSecret: "fixture-web-tls",
		};
		beforeAdmin.automaticTemplatePublication.clusterTLS.serverSecretName =
			"fixture-tls";
		beforeAdmin.publicationAdminIngress.sourceNetwork = {
			address: "192.0.2.0",
			prefixLength: 24,
		};
		beforeAdmin.images = { ...beforeAdmin.images };
		const liveValues = structuredClone(beforeAdmin);
		const oldList = [...beforeAdmin.publicationAdminIngress.publicationIds];
		const adminIds = oldList.map((id) =>
			id === selected.claude ? newCodex : id,
		);
		liveValues.publicationAdminIngress = {
			...liveValues.publicationAdminIngress,
			publicationIds: adminIds,
			rollbackPublicationIds: oldList,
		};
		const candidateValues = structuredClone(liveValues);
		candidateValues.automaticTemplatePublication.publicationIds.codex =
			newCodex;
		const helm = execFileSync("which", ["helm"], { encoding: "utf8" }).trim();
		const baselineManifest = render(helm, liveValues, true);
		const candidateManifest = render(helm, candidateValues, true);
		const { stringify } = await import("yaml");
		const hooks = (await docs(render(helm, liveValues)))
			.filter((item) => item.metadata.annotations?.["helm.sh/hook"])
			.map((item) => ({
				name: item.metadata.name,
				events: item.metadata.annotations["helm.sh/hook"].split(","),
				manifest: stringify(item),
			}));
		const authority = JSON.stringify({
			schemaVersion: 1,
			publications: records,
		});
		const declaration = {
			schemaVersion: 1,
			preparationRunAttempt: "7003/1",
			expectedDeployedRevision: baseRevision,
			appSourceSha: appSource,
			sdkDigest: registrations[1].imageDigest,
			oldCodexId: oldCodex,
			newCodexId: newCodex,
		};
		const original = {
			run: 7001,
			attempt: 2,
			executor: f.nativeRun.head_sha,
			helmCommit: beforeAdmin.deploymentRelease.environmentCommit,
			artifacts: Object.values(f.artifacts).map(({ id, digest }) => ({
				id,
				digest,
			})),
		};
		const prepApproval = {
			required: true,
			reasons: ["publication-administrator-preparation"],
		};
		const common = {
			schemaVersion: 1,
			kind: "agent-infra-production-deploy",
			command: "deploy",
			passed: true,
			run: { id: "7003", attempt: "1" },
			sourceSha: appSource,
			helmCommit: prepareCommit,
			version: beforeAdmin.deploymentRelease.version,
			publication: {
				runId: beforeAdmin.deploymentRelease.source.releaseRun,
				attempt: beforeAdmin.deploymentRelease.source.attempt,
			},
			revisionBefore: 112,
			approval: prepApproval,
		};
		const preparation = {
			original,
			originals,
			apiReplicas: 2,
			declarationSha256: digest(JSON.stringify(f.admin.declaration)),
			planSha256: "f".repeat(64),
			failedResume: {
				run: 7002,
				attempt: 1,
				artifact: { id: f.admin.artifact.id, digest: f.admin.artifact.digest },
			},
			newPublicationId: newCodex,
			measurement: {
				outcome: "reuse",
				sha256: digest(liveValues.deploymentPreflightResults),
			},
			writes: [],
		};
		const artifactSource = f.admin.artifact.workflow_run;
		const plan = writeArtifact(
			root,
			artifactSource,
			85,
			7003,
			"deploy-plan-receipt-1",
			{
				...common,
				phase: "plan",
				administratorPreparation: preparation,
			},
		);
		const apply = writeArtifact(
			root,
			artifactSource,
			86,
			7003,
			"deploy-apply-receipt-1",
			{
				...common,
				phase: "apply",
				revisionAfter: baseRevision,
				approval: { ...prepApproval, approved: true },
				steps: [{ name: "verify", exitCode: 0 }],
				administratorPreparation: {
					...preparation,
					authorityVerified: true,
					routes: "installed",
					verify: "passed",
					newPublication: candidate,
					planArtifact: {
						id: plan.id,
						digest: plan.digest,
						executor: f.nativeRun.head_sha,
						run: "7003",
						attempt: "1",
					},
				},
			},
		);
		const data = {
			root,
			withAgent,
			databaseUrl: testDatabase.databaseUrl,
			containerName: testDatabase.containerName,
			helm,
			beforeAdmin,
			liveValues,
			candidateValues,
			baselineManifest,
			candidateManifest,
			baselineResources: await docs(baselineManifest),
			candidateResources: await docs(candidateManifest),
			hooks,
			declaration,
			authority,
			registrations,
			artifacts: [plan, apply],
			administratorDeclaration: f.admin.declaration,
			native: f.nativeRun,
			originalPrior: actualPrior,
			candidateId: newCodex,
		};
		const fixture = join(root, "forward-fixture.json");
		write(fixture, data);
		const gate = join(
			root,
			"fixture",
			"agent-infra",
			"scripts",
			"deploy-gate.mjs",
		);
		writeFileSync(
			gate,
			`import {existsSync,readFileSync} from "node:fs";
			const file = process.argv[process.argv.indexOf("--rendered")+1];
			if (!readFileSync(file,"utf8").includes("agent-infra-worker")) process.exit(1);
			const adopted = existsSync(${JSON.stringify(join(root, "forward-adopted"))});
			console.log(JSON.stringify({schemaVersion:1,kind:"agent-infra-deploy-gate",release:"agent-infra",namespace:"agent-infra",
				sourceSha:${JSON.stringify(appSource)},currentRevision: adopted ? 114 : 113, rolls: adopted ? [] : ["api","worker"],
				activeExecutions:0,approvalReasons:[],migrations:{platform:{pending:0,databaseAhead:false},directory:{pending:0,databaseAhead:false}}}));`,
		);
		return data;
	} finally {
		await sql.end();
		await store.close();
		await outbox.close();
	}
}

const adopted = (f) => existsSync(join(f.root, "forward-adopted"));
const pendingWorker = (f) => join(f.root, "forward-pending-worker");
const signatureCount = (f) => {
	const path = join(f.root, "forward-events");
	return existsSync(path)
		? readFileSync(path, "utf8")
				.split("\n")
				.filter((line) => line.startsWith("signed status")).length
		: 0;
};
const trace = (f, event) =>
	appendFileSync(join(f.root, "forward-events"), `${event}\n`);
const stateFile = (f) => join(f.root, "forward-adopted");
const currentValues = (f) => (adopted(f) ? f.candidateValues : f.liveValues);
const liveRevision = (f) => (adopted(f) ? nextRevision : baseRevision);
const status = (f, revision) => ({
	name: "agent-infra",
	namespace: "agent-infra",
	version: revision,
	info: {
		status: revision === liveRevision(f) ? "deployed" : "superseded",
		last_deployed: revision === nextRevision ? installedAt : publishedAt,
		...(revision === nextRevision && {
			description: readFileSync(stateFile(f), "utf8"),
		}),
	},
	hooks: f.hooks.map((item) => ({
		...item,
		...(revision === nextRevision && {
			last_run: {
				phase: "Succeeded",
				started_at: installedAt,
				completed_at: installedAt,
			},
		}),
	})),
});
const configFor = (resources, component) => {
	const deployment = resources.find(
		(item) =>
			item.kind === "Deployment" &&
			item.metadata.name === `agent-infra-${component}`,
	);
	const config = deployment.spec.template.spec.volumes.find(
		(volume) => volume.name === `${component}-configuration`,
	).secret.secretName;
	return {
		deployment,
		secret: resources.find(
			(item) => item.kind === "Secret" && item.metadata.name === config,
		),
	};
};

function makeDiff(f) {
	const before = f.baselineResources;
	const after = f.candidateResources;
	const results = [];
	for (const component of ["api", "worker"]) {
		const old = configFor(before, component);
		const target = configFor(after, component);
		const volume = target.deployment.spec.template.spec.volumes.findIndex(
			(item) => item.name === `${component}-configuration`,
		);
		const changes = [
			{
				field: "secretName",
				path: `spec.template.spec.volumes[${volume}].secret`,
				change: "replace",
				oldValue: old.secret.metadata.name,
				newValue: target.secret.metadata.name,
			},
		];
		if (component === "api") {
			const field = "agent-infra.agora.io/template-publication-config";
			changes.push({
				field,
				path: "metadata.annotations",
				change: "replace",
				oldValue: old.deployment.metadata.annotations[field],
				newValue: target.deployment.metadata.annotations[field],
			});
		}
		results.push(
			{ kind: "Secret", name: old.secret.metadata.name, changeType: "REMOVE" },
			{ kind: "Secret", name: target.secret.metadata.name, changeType: "ADD" },
			{
				kind: "Deployment",
				name: target.deployment.metadata.name,
				changeType: "MODIFY",
				changes,
			},
		);
	}
	return results.map((item) => ({
		...item,
		namespace: "agent-infra",
		changesSuppressed: false,
	}));
}

async function openApi(f, waitForReadback) {
	const { createApiPublicationConfiguration } = await import(authorityAdapter);
	const { createAutomaticTemplatePublicationAppV1 } = await api();
	const config = createApiPublicationConfiguration(
		undefined,
		async () => f.authority,
	);
	const instance = createAutomaticTemplatePublicationAppV1({
		databaseUrl: f.databaseUrl,
		identity: {
			async resolve() {
				return administrator;
			},
		},
		automaticPublication: {
			...config,
			resolveAdministrator: async (id) =>
				id === administrator.userId ? administrator : null,
		},
		...(f.withAgent && {
			channelPolicy: { revision: "fixture-channels", bindings: [] },
			modelCatalog: {
				revision: "fixture-model-catalog",
				load: async () => {
					throw new Error("publication must keep the original model");
				},
			},
			registry: {
				endpoint: "https://registry.test",
				imageReferencePrefix: "registry.test/catalog",
				admissionPolicyRef: "fixture-policy",
				async fetch(request) {
					const path = decodeURIComponent(
						new URL(request instanceof Request ? request.url : request)
							.pathname,
					);
					if (path.endsWith(`/manifests/${forwardWorkerImageDigest}`)) {
						await waitForReadback?.();
						return new Response(imageManifest, {
							headers: {
								"content-type": "application/vnd.oci.image.manifest.v1+json",
								"docker-content-digest": forwardWorkerImageDigest,
							},
						});
					}
					if (path.endsWith(`/blobs/${imageConfigDigest}`))
						return new Response(imageConfig, {
							headers: {
								"content-type": "application/vnd.oci.image.config.v1+json",
							},
						});
					return new Response(null, { status: 404 });
				},
				policy: {
					authorize: async () => ({
						status: "admitted",
						decisionRef: "fixture-approved-image",
						evaluatedAt: new Date().toISOString(),
					}),
				},
			},
		}),
		templates: f.registrations.map((row) => ({
			...row,
			imageReference: `${row.modelBinding.imageRepository}@${row.imageDigest}`,
			allowedEnvironmentKeys: [],
			allowedSecretKeys: [],
			platformManagedKeys: [],
			connectionEnabled: true,
			loadValidation: async () => row.validation,
		})),
	});
	return { instance, config };
}

async function workerRun(f, id, supplied, loseCompletion) {
	const { createTemplatePublicationServiceTransportV1 } = await import(
		"@agent-infra/platform-core"
	);
	const { createWorkerTemplatePublicationV1 } = await import(
		"../../apps/platform-worker/src/template-publication-worker.ts"
	);
	const { instance, config } = supplied ?? (await openApi(f));
	const binding = await config.loadBinding(id);
	const send = createTemplatePublicationServiceTransportV1({
		currentKey: () => config.serviceAuthentication.currentKey(id),
		fetch: async (request) => {
			const response = await instance.app.fetch(request);
			if (new URL(request.url).pathname.endsWith("/run-automatic")) {
				assert.equal(response.status, 202);
				trace(f, `worker run ${id}`);
				if (loseCompletion) {
					assert.equal((await response.clone().json()).status, "completed");
					throw new Error(
						"synthetic lost Worker completion response after commit",
					);
				}
			}
			return response;
		},
	});
	const worker = createWorkerTemplatePublicationV1({
		databaseUrl: f.databaseUrl,
		templateModelBindings: f.registrations.map((row) => row.modelBinding),
		publications: [
			{ ...binding, origin, request: (request) => send.request(request) },
		],
	});
	try {
		await worker.runOnce();
	} finally {
		await worker.close();
		if (!supplied) await instance.close();
	}
}

const fetchBefore = globalThis.fetch;

async function observeProcessingWorker(f, id) {
	const script = readFileSync(
		asFile("deploy/ack/production-publication-admin-read.ts"),
		"utf8",
	);
	const secret = configFor(f.candidateResources, "api").secret;
	const input = readFileSync(join(f.root, "forward-ready-reader-input"));
	const pendingReports = [0, 1].map(() => {
		const child = readMountedPod(f, script, secret, input);
		assert.equal(child.status, 0, child.stderr);
		return JSON.parse(child.stdout);
	});
	write(join(f.root, "forward-before-worker-claim.json"), pendingReports);
	const enteredRegistry = Promise.withResolvers();
	const marker = join(f.root, "forward-unknown-observed");
	const owned = await openApi(f, async () => {
		if (!existsSync(marker)) trace(f, "worker reached target admission");
		enteredRegistry.resolve();
		const signal = AbortSignal.timeout(20_000);
		while (!existsSync(marker)) await delay(25, undefined, { signal });
	});
	const run = workerRun(f, id, owned, false).finally(() =>
		owned.instance.close(),
	);
	await Promise.race([
		enteredRegistry.promise,
		run.then(() => {
			throw new Error("Worker finished before reaching the registry gate");
		}),
	]);
}

if (
	process.env.FORWARD_FIXTURE &&
	process.argv[1]?.endsWith("/deploy/ack/production-deploy.ts")
) {
	const run = childProcess.spawnSync;
	childProcess.spawnSync = (command, args, options) => {
		const get = args?.indexOf("get") ?? -1;
		if (
			command !== "kubectl" ||
			get === -1 ||
			args[get + 1] !== "-f" ||
			args[get + 2] !== "-" ||
			!args.includes("--show-managed-fields") ||
			typeof options?.input !== "string"
		)
			return run(command, args, options);

		// The synthetic kubectl runs Node through Bash. Keep the exact bytes
		// on stdin but give its synchronous reader EOF from a local file.
		const inputPath = join(
			dirname(process.env.FORWARD_FIXTURE),
			`manifest-stdin-${process.pid}`,
		);
		writeFileSync(inputPath, options.input, { flag: "wx", mode: 0o600 });
		const fd = openSync(inputPath, "r");
		try {
			unlinkSync(inputPath);
			return run(command, args, {
				...options,
				input: undefined,
				stdio: [fd, "pipe", "pipe"],
			});
		} finally {
			closeSync(fd);
		}
	};
	syncBuiltinESMExports();
}

if (process.env.FORWARD_FIXTURE)
	globalThis.fetch = async (request, options) => {
		if (!(request instanceof Request) || new URL(request.url).origin !== origin)
			return fetchBefore(request, options);
		const f = read(process.env.FORWARD_FIXTURE);
		assert.ok(options.dispatcher);
		const [, id, intent] = /\/([^/]+)\/(status|activate)-automatic$/u.exec(
			new URL(request.url).pathname,
		);
		trace(f, `signed ${intent} ${id}`);
		if (process.env.FORWARD_DRIFT === "tls")
			throw new Error("synthetic CA/connection refusal");
		const owned = await openApi(f);
		try {
			const response = await owned.instance.app.fetch(request);
			if (intent !== "activate" || response.status !== 202) return response;
			assert.ok(adopted(f));
			const drift = process.env.FORWARD_DRIFT;
			if (drift === "processing-readback" && id === f.candidateId) {
				await observeProcessingWorker(f, id);
			} else if (
				drift === "settling-readback" ||
				(["completion-response", "split-readback"].includes(drift) &&
					id === f.candidateId)
			) {
				writeFileSync(pendingWorker(f), id);
			} else {
				await workerRun(f, id, owned, false);
				if (["operation-readback", "unknown-readback"].includes(drift))
					writeFileSync(join(f.root, drift), id);
			}
			if (id === f.candidateId)
				throw new Error("synthetic lost activation response after commit");
			return response;
		} finally {
			await owned.instance.close();
		}
	};

const releaseOwnership = {
	"meta.helm.sh/release-name": "agent-infra",
	"meta.helm.sh/release-namespace": "agent-infra",
};
const clusterKinds = [
	"ClusterRole",
	"ClusterRoleBinding",
	"ValidatingAdmissionPolicy",
	"ValidatingAdmissionPolicyBinding",
	"MutatingAdmissionPolicy",
	"MutatingAdmissionPolicyBinding",
];
function toLive(resource, ownership = false) {
	const result = structuredClone(resource);
	const { metadata, kind } = result;
	if (!clusterKinds.includes(kind)) metadata.namespace ??= "agent-infra";
	Object.assign(metadata, {
		uid: `uid-${kind}-${metadata.name}`,
		resourceVersion: "42",
		generation: 7,
	});
	if (ownership) {
		metadata.labels = {
			...metadata.labels,
			"app.kubernetes.io/managed-by": "Helm",
		};
		metadata.annotations = { ...metadata.annotations, ...releaseOwnership };
		metadata.managedFields = [
			{
				manager: "helm",
				operation: "Update",
				apiVersion: result.apiVersion,
				fieldsV1: {
					"f:metadata": {
						"f:annotations": Object.fromEntries(
							Object.keys(releaseOwnership).map((key) => [`f:${key}`, {}]),
						),
					},
				},
			},
		];
	}
	if (kind === "Deployment") {
		const replicas = result.spec.replicas;
		result.status = {
			observedGeneration: 7,
			updatedReplicas: replicas,
			readyReplicas: replicas,
			replicas,
		};
	}
	return result;
}

function readMountedPod(f, script, secret, input) {
	const folder = join(f.root, "forward-pod");
	mkdirSync(folder, { recursive: true });
	for (const [file, value] of Object.entries(secret.data))
		writeFileSync(join(folder, file), Buffer.from(value, "base64"));
	writeFileSync(join(folder, "publications.json"), f.authority);
	writeFileSync(
		join(folder, "deployment.mjs"),
		`export const createPlatformApiAssemblyInput = () => ({
		files: { resolveActor: async id => id === ${JSON.stringify(administrator.userId)} ? ${JSON.stringify(administrator)} : null },
	});`,
	);
	const storePackageReal = asFile("packages/platform-store");
	if (!existsSync(join(folder, "platform-store"))) {
		symlinkSync(storePackageReal, join(folder, "platform-store"), "dir");
		symlinkSync(asFile("node_modules"), join(folder, "node_modules"), "dir");
	}
	return spawnSync(
		process.execPath,
		[
			"--import",
			new URL("./production-publication-reader-pod.mjs", import.meta.url)
				.pathname,
			"--input-type=module-typescript",
			"-e",
			script,
		],
		{
			input,
			encoding: "utf8",
			env: {
				...process.env,
				NODE_OPTIONS: "",
				RECOVERY_POD_ROOT: folder,
				FORWARD_READER_FIXTURE: "1",
				PLATFORM_API_CONFIGURATION_MODULE:
					"file:///app/deployment/configuration.mjs",
				PLATFORM_DATABASE_URL: f.databaseUrl,
			},
		},
	);
}

async function mountedReader(f, pod, script, secret) {
	const input = readFileSync(0);
	const child = readMountedPod(f, script, secret, input);
	process.stderr.write(child.stderr ?? "");
	if (child.status !== 0) return child.status ?? 1;
	const drift = process.env.FORWARD_DRIFT;
	const pending = pendingWorker(f);
	const frozen = join(f.root, "forward-first-snapshot.json");
	let report = JSON.parse(child.stdout);
	if (
		drift === "processing-readback" &&
		adopted(f) &&
		report.candidate.status === "prepared"
	)
		writeFileSync(join(f.root, "forward-ready-reader-input"), input);
	if (drift === "processing-readback" && report.candidate.counts.unknown > 0) {
		assert.equal(report.candidate.status, "active");
		assert.equal(report.candidate.operationStatus, "processing");
		assert.equal(report.candidate.counts.unknown, 1);
		trace(f, `unknown from active Worker ${pod}`);
		write(join(f.root, `forward-claim-${pod}.json`), report);
		if (pod.endsWith("-1"))
			writeFileSync(join(f.root, "forward-unknown-observed"), "");
	}
	if (existsSync(pending)) {
		const id = readFileSync(pending, "utf8");
		if (drift === "split-readback") write(frozen, report);
		await workerRun(f, id, undefined, drift === "completion-response");
		unlinkSync(pending);
	}
	if (drift === "split-readback" && existsSync(frozen) && pod.endsWith("-0")) {
		report = read(frozen);
		trace(f, "split report " + pod);
	}
	if (["operation-readback", "unknown-readback"].includes(drift)) {
		const marker = join(f.root, drift);
		if (existsSync(marker)) {
			const id = readFileSync(marker, "utf8");
			const row = [report.candidate, ...report.originals].find(
				(entry) => entry.publicationId === id,
			);
			if (drift === "unknown-readback") {
				row.counts = { applied: 0, rejected: 0, pending: 0, unknown: 1 };
			} else if (pod.endsWith("-0")) {
				row.operationId = "private-fixture-canary";
			}
			trace(f, drift + " " + pod);
		}
	}
	process.stdout.write(JSON.stringify(report));
	return 0;
}

function readFixtureDirectoryAcl(f, args, drift) {
	const sql = readFileSync(0, "utf8");
	assert.match(sql, /BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;/u);
	assert.doesNotMatch(sql, /\b(?:GRANT|REVOKE)\b/u);
	assert.equal(args[args.indexOf("-U") + 1], "agent_infra_admin");
	assert.equal(args[args.indexOf("-d") + 1], "agent_infra_directory");
	const psql = (options, input) =>
		execFileSync(
			"docker",
			[
				"exec",
				"-i",
				f.containerName,
				"psql",
				"-U",
				"platform_test",
				"-d",
				"platform_test",
				...options,
			],
			{ input, encoding: "utf8" },
		);
	const changed =
		drift === "directory-acl" && signatureCount(f) >= 10 && !adopted(f);
	const insert = "INSERT ON TABLE enterprise_directory.snapshots";
	if (changed)
		psql([
			"-XqAt",
			"-v",
			"ON_ERROR_STOP=1",
			"-c",
			"REVOKE " + insert + " FROM " + directoryRuntimeRole,
		]);
	try {
		trace(f, "directory ACL readback");
		return psql(args.slice(args.indexOf("-XqAt")), sql);
	} finally {
		if (changed)
			psql([
				"-XqAt",
				"-v",
				"ON_ERROR_STOP=1",
				"-c",
				"SET ROLE " +
					directoryMigrationRole +
					"; GRANT " +
					insert +
					" TO " +
					directoryRuntimeRole,
			]);
	}
}

const jobUid = (name, released) =>
	name === "agent-infra-minio-bucket"
		? null
		: "fixture-" + name.split("-")[2] + "-job" + (released ? "-upgraded" : "");

async function liveHookJob(f, name) {
	const uid = jobUid(name, adopted(f));
	if (!uid) return null;
	const [live] = await docs(
		f.hooks.find((hook) => hook.name === name).manifest,
	);
	const labels = {
		"batch.kubernetes.io/controller-uid": uid,
		"batch.kubernetes.io/job-name": name,
		"controller-uid": uid,
		"job-name": name,
	};
	live.metadata = {
		...live.metadata,
		namespace: "agent-infra",
		uid,
		resourceVersion: "1",
		creationTimestamp: adopted(f) ? installedAt : publishedAt,
	};
	Object.assign(live.spec, {
		completionMode: "NonIndexed",
		completions: 1,
		manualSelector: false,
		parallelism: 1,
		podReplacementPolicy: "TerminatingOrFailed",
		suspend: false,
		selector: { matchLabels: { "batch.kubernetes.io/controller-uid": uid } },
	});
	live.spec.template.metadata = { ...live.spec.template.metadata, labels };
	Object.assign(live.spec.template.spec, {
		dnsPolicy: "ClusterFirst",
		schedulerName: "default-scheduler",
		terminationGracePeriodSeconds: 30,
	});
	for (const container of live.spec.template.spec.containers) {
		Object.assign(container, {
			imagePullPolicy: "IfNotPresent",
			terminationMessagePath: "/dev/termination-log",
			terminationMessagePolicy: "File",
		});
	}
	live.status = { conditions: [{ type: "Complete", status: "True" }] };
	return live;
}

async function runCommand(f, tool, args) {
	const send = (value) => process.stdout.write(JSON.stringify(value));
	const say = (value) => process.stdout.write(value);
	const cmd = args.join(" ");
	const drift = process.env.FORWARD_DRIFT;
	if (tool === "git") {
		if (args[2] === "diff" && args.includes("--name-only")) {
			const paths = [
				"agent-infra/environments/prod/publication-forward.json",
				"agent-infra/values-prod.yaml",
				"agent-infra/.secrets/p1/config/api/configuration.mjs",
				"agent-infra/.secrets/p1/config/worker/configuration.mjs",
			];
			// Without --no-renames, the existing preview destination can hide the removed production source.
			if (drift === "production-path" && args.includes("--no-renames"))
				paths.push("agent-infra/.secrets/prod/config/api/configuration.mjs");
			const separator = args.includes("-z") ? "\0" : "\n";
			say(paths.join(separator) + separator);
		} else if (
			args[2] === "show" &&
			args[3]?.endsWith("publication-forward.json")
		)
			send(f.declaration);
		else if (
			args[2] === "show" &&
			args[3]?.endsWith("publication-admin-prepare.json")
		)
			send(f.administratorDeclaration);
		else if (args[2] === "show" && args[3]?.endsWith("values-prod.yaml")) {
			const current = args[3].startsWith("HEAD:");
			const values = structuredClone(
				current ? f.candidateValues : f.beforeAdmin,
			);
			delete values.publicationAdminIngress.rollbackPublicationIds;
			send(values);
		} else return 88;
		return 0;
	}
	if (tool === "gh") {
		const url = args.at(-1);
		const nativeRun =
			/\/actions\/runs\/(42|7003)\/attempts\/1(?:\/jobs\?|$)/u.exec(url)?.[1];
		if (nativeRun && !url.includes("/jobs?"))
			send({
				...f.native,
				id: Number(nativeRun),
				run_attempt: 1,
				conclusion: nativeRun === "42" ? "failure" : "success",
			});
		else if (nativeRun) {
			const jobs = [
				[
					"Plan",
					["Download trusted executor code", "Plan", "Upload plan receipt"],
				],
				["Approve", ["Record approval"]],
				[
					"Apply",
					["Download trusted executor code", "Apply", "Upload apply receipt"],
				],
			].map(([name, names], index) => ({
				name,
				id: 530 + index,
				run_id: Number(nativeRun),
				run_attempt: 1,
				head_sha: f.native.head_sha,
				status: "completed",
				conclusion:
					nativeRun === "42" && name === "Apply" ? "failure" : "success",
				started_at:
					name === "Apply" ? "2026-01-01T00:05:00Z" : "2026-01-01T00:00:00Z",
				completed_at:
					name === "Apply" ? "2026-01-01T00:20:00Z" : "2026-01-01T00:04:00Z",
				steps: names.map((name) => ({
					name,
					conclusion:
						nativeRun === "42" && name === "Apply" ? "failure" : "success",
				})),
			}));
			send({ jobs, total_count: jobs.length });
		} else if (url.endsWith("/actions/jobs/532/logs"))
			say("2026-01-01T00:00:00Z   PLANNED_DEPLOY_IDENTITY: direct-oidc\n");
		else if (url.includes("/runs/7003/artifacts?")) {
			const match = f.artifacts.find((item) =>
				url.includes(`name=${item.name}&`),
			);
			send({ artifacts: [match], total_count: 1 });
		} else if (/\/artifacts\/(85|86)\/zip$/u.test(url))
			say(readFileSync(join(f.root, `${url.split("/").at(-2)}.zip`)));
		else if (/\/runs\/4[3-5]\/artifacts\?/u.test(url)) {
			const run = url.split("/").at(-2);
			send({
				artifacts: [read(join(f.root, "plan-artifact-" + run + ".json"))],
				total_count: 1,
			});
		} else if (/\/artifacts\/14[3-5]\/zip$/u.test(url))
			say(readFileSync(join(f.root, url.split("/").at(-2) + ".zip")));
		else return 88;
		return 0;
	}
	if (tool === "helm") {
		const revision =
			Number(args[args.indexOf("--revision") + 1]) || liveRevision(f);
		const valueAt =
			revision === 112
				? f.beforeAdmin
				: revision === baseRevision
					? f.liveValues
					: f.candidateValues;
		if (args.includes("history")) {
			send([
				{ revision: 112, status: "superseded" },
				{
					revision: baseRevision,
					status: adopted(f) ? "superseded" : "deployed",
				},
				...(adopted(f) ? [{ revision: nextRevision, status: "deployed" }] : []),
			]);
		} else if (args.includes("status")) send(status(f, revision));
		else if (cmd.includes("get values")) send(valueAt);
		else if (cmd.includes("get manifest"))
			say(revision === nextRevision ? f.candidateManifest : f.baselineManifest);
		else if (args[0] === "version") say("v3.18.5+gb78692c\n");
		else if (args[0] === "template")
			say(
				render(
					f.helm,
					JSON.parse(readFileSync(0, "utf8")),
					args.includes("--no-hooks"),
				),
			);
		else if (args[0] === "diff" && args[1] === "version") say("3.15.15\n");
		else if (args[0] === "diff") {
			assert.ok(
				args.includes("--dry-run=server") &&
					args.includes("--three-way-merge-mode=server"),
			);
			trace(f, "helm server diff");
			const values = JSON.parse(readFileSync(0, "utf8"));
			const changing =
				values.automaticTemplatePublication.publicationIds.codex !==
				currentValues(f).automaticTemplatePublication.publicationIds.codex;
			const changes = changing ? makeDiff(f) : [];
			if (changing && drift === "server-diff")
				changes.push({
					kind: "PersistentVolumeClaim",
					name: "unexpected-pvc",
					namespace: "agent-infra",
					changeType: "REMOVE",
				});
			send(changes);
		} else if (args[0] === "upgrade") {
			assert.ok(
				args.includes("--atomic") &&
					args.includes("--wait") &&
					!args.includes("--no-hooks") &&
					!adopted(f),
			);
			assert.deepEqual(JSON.parse(readFileSync(0, "utf8")), f.candidateValues);
			trace(f, "helm upgrade");
			const hooks = f.hooks.filter(
				(hook) =>
					hook.events.includes("pre-upgrade") ||
					hook.events.includes("post-upgrade"),
			);
			hooks.sort(
				(left, right) =>
					Number(left.events.includes("post-upgrade")) -
						Number(right.events.includes("post-upgrade")) ||
					left.name.localeCompare(right.name),
			);
			for (const hook of hooks) {
				if (await liveHookJob(f, hook.name))
					trace(f, "helm hook delete " + hook.name);
				trace(f, "helm hook create " + hook.name);
				if (hook.name === "agent-infra-directory-migration") {
					const sql = (await database()).openPostgresTestClient(f);
					try {
						await sql.begin(async (tx) => {
							if (drift === "after-helm-ledger") {
								await tx`update fixture_forward_migration_history set hash = ${"2".repeat(64)}
									where ledger = 'platform' and created_at = 1`;
							}
							await tx.unsafe("SET LOCAL ROLE " + directoryMigrationRole);
							for (const grant of directoryGrants) await tx.unsafe(grant);
						});
					} finally {
						await sql.end();
					}
				}
				if (hook.name === "agent-infra-minio-bucket")
					trace(f, "helm hook delete " + hook.name);
			}
			const description = args[args.indexOf("--description") + 1];
			assert.match(
				description,
				/^publication-forward:42\/1:84:sha256:[a-f0-9]{64}$/u,
			);
			writeFileSync(stateFile(f), description);
			await workerRun(f, f.candidateId);
		} else return 88;
		return 0;
	}
	if (tool !== "kubectl") return 88;
	if (
		cmd.includes("get secret production-secret-baseline") ||
		cmd.includes("get secret production-preflight-results")
	)
		return 88;
	const resources = adopted(f) ? f.candidateResources : f.baselineResources;
	const get = args.indexOf("get");
	const exec = args.indexOf("exec");
	if (args.includes("can-i")) {
		const resource = args[args.indexOf("can-i") + 2];
		if (resource.startsWith("jobs.batch"))
			trace(
				f,
				`hook permission ${args[args.indexOf("can-i") + 1]} ${resource}`,
			);
		if (drift === "hook-permission" && resource.startsWith("jobs.batch"))
			say("no\n");
		else say("yes\n");
	} else if (cmd.includes("get -f - --show-managed-fields")) {
		send({
			items: (await docs(readFileSync(0, "utf8"))).map((item) =>
				toLive(item, true),
			),
		});
	} else if (args.includes("patch") && args.includes("--dry-run=server")) {
		const patch = args.indexOf("patch");
		const resource = resources.find(
			(item) => item.metadata.name === args[patch + 2],
		);
		assert.ok(resource);
		send(toLive(resource, true));
	} else if (cmd.includes("create --dry-run=server")) {
		const input = JSON.parse(readFileSync(0, "utf8"));
		assert.equal(input.kind, "Secret");
		trace(f, `secret server dry-run ${input.metadata.name}`);
		send(input);
	} else if (cmd.includes("get Secret fixture-authority"))
		send({ data: { "publications.json": b64(f.authority) } });
	else if (cmd.includes("get ConfigMap fixture-ca"))
		send({ data: { "ca.crt": "-----BEGIN CERTIFICATE-----" } });
	else if (cmd.includes("get statefulset agent-infra-postgres"))
		send({ metadata: { uid: "fixture-postgres" } });
	else if (cmd.includes("get pod agent-infra-postgres-0"))
		send({
			metadata: {
				ownerReferences: [
					{ controller: true, kind: "StatefulSet", uid: "fixture-postgres" },
				],
			},
			status: { conditions: [{ type: "Ready", status: "True" }] },
		});
	else if (cmd.includes("exec -i agent-infra-postgres-0"))
		say(readFixtureDirectoryAcl(f, args, drift));
	else if (cmd.includes("get job ") && args.includes("--ignore-not-found")) {
		const name = args[get + 2];
		const job = await liveHookJob(f, name);
		if (job) {
			if (
				drift === "hook-job" &&
				name === "agent-infra-directory-migration" &&
				signatureCount(f) >= 10
			)
				job.spec.template.spec.containers[0].image =
					"registry.test/changed:drift";
			send(job);
		}
	} else if (
		cmd.includes("get pods -o json") ||
		cmd.includes("get pods -l batch.kubernetes.io/controller-uid=")
	) {
		const items = f.hooks.flatMap(({ name, events }) => {
			const uid = jobUid(name, adopted(f));
			if (!uid || !events.includes("pre-upgrade")) return [];
			const labelDrift =
				drift === "hook-pod-label" &&
				name === "agent-infra-directory-migration" &&
				signatureCount(f) >= 10;
			return [
				{
					metadata: {
						name: name + "-fixture",
						namespace: "agent-infra",
						uid: uid + "-pod",
						labels: {
							"batch.kubernetes.io/controller-uid": labelDrift
								? "unexpected"
								: uid,
						},
						ownerReferences: [{ kind: "Job", name, uid, controller: true }],
					},
					status: { phase: "Succeeded" },
				},
			];
		});
		const selector = args.includes("-l")
			? args[args.indexOf("-l") + 1].split("=")[1]
			: null;
		send({
			items: selector
				? items.filter(
						(pod) =>
							pod.metadata.labels["batch.kubernetes.io/controller-uid"] ===
							selector,
					)
				: items,
		});
	} else if (cmd.includes("exec agent-infra-postgres-0")) {
		const databases = {
			agent_infra_platform: ["platform", "platform_migrations.history"],
			agent_infra_directory: [
				"enterprise-directory",
				"enterprise_directory_migrations.history",
			],
		};
		const [ledger, table] = databases[args[args.indexOf("-d") + 1]];
		assert.equal(args[args.indexOf("-U") + 1], "agent_infra_admin");
		assert.equal(
			args.at(-1),
			"BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout = '6s'; " +
				"SELECT json_agg(json_build_array(created_at, hash) ORDER BY id) FROM " +
				table +
				"; COMMIT;",
		);
		const sql = (await database()).openPostgresTestClient(f);
		try {
			const [row] = await sql.begin(
				"read only",
				(tx) => tx`
				select json_agg(json_build_array(created_at, hash) order by created_at) as history
				from fixture_forward_migration_history where ledger = ${ledger}
			`,
			);
			if (drift === "ledger" && signatureCount(f) >= 10 && !adopted(f))
				row.history.at(-1)[1] = "2".repeat(64);
			trace(f, "migration ledger");
			send(row.history);
		} finally {
			await sql.end();
		}
	} else if (
		cmd.includes("get pods -l app.kubernetes.io/component=skill-object-storage")
	) {
		const deployment = resources.find(
			(item) =>
				item.kind === "Deployment" &&
				item.metadata.name === "agent-infra-minio",
		);
		send({
			items: [
				{
					metadata: {
						name: "agent-infra-minio-fixture-0",
						uid: "fixture-minio-pod",
						labels: deployment.spec.template.metadata.labels,
						ownerReferences: [
							{
								kind: "ReplicaSet",
								controller: true,
								name: "agent-infra-minio-fixture",
								uid: "fixture-minio-rs",
							},
						],
					},
					spec: deployment.spec.template.spec,
					status: { conditions: [{ type: "Ready", status: "True" }] },
				},
			],
		});
	} else if (cmd.includes("get replicaset agent-infra-minio-fixture")) {
		send({
			metadata: {
				uid: "fixture-minio-rs",
				ownerReferences: [
					{
						controller: true,
						kind: "Deployment",
						uid: "uid-Deployment-agent-infra-minio",
					},
				],
			},
		});
	} else if (cmd.includes("exec -i agent-infra-minio-fixture-0")) {
		assert.equal(readFileSync(0, "utf8"), "agent-infra-skill-packages");
		assert.match(args.at(-1), /HeadBucketCommand.*GetBucketVersioningCommand/u);
		assert.doesNotMatch(
			args.at(-1),
			/CreateBucketCommand|PutBucketVersioningCommand/u,
		);
		const changed =
			drift === "bucket" && signatureCount(f) >= 10 && !adopted(f);
		trace(f, "bucket versioning readback");
		say(changed ? "versioning-suspended" : "versioning-enabled");
	} else if (
		cmd.includes("get pods -l app.kubernetes.io/component=platform-")
	) {
		const component = args[args.indexOf("-l") + 1].split("-").at(-1);
		const { deployment } = configFor(resources, component);
		send({
			items: Array.from({ length: deployment.spec.replicas }, (_, i) => ({
				metadata: {
					name: `agent-infra-${component}-fixture-${i}`,
					namespace: "agent-infra",
					ownerReferences: [
						{
							controller: true,
							kind: "ReplicaSet",
							name: `agent-infra-${component}-fixture`,
							uid: `rs-${component}`,
						},
					],
				},
				spec: deployment.spec.template.spec,
				status: { conditions: [{ type: "Ready", status: "True" }] },
			})),
		});
	} else if (cmd.includes("get replicaset agent-infra-")) {
		const component = args[get + 2].split("-")[2];
		send({
			metadata: {
				uid: `rs-${component}`,
				ownerReferences: [
					{
						controller: true,
						kind: "Deployment",
						uid: `uid-Deployment-agent-infra-${component}`,
					},
				],
			},
		});
	} else if (cmd.includes("exec -i agent-infra-api-fixture-"))
		return mountedReader(
			f,
			args[exec + 2],
			args.at(-1),
			configFor(resources, "api").secret,
		);
	else if (cmd.includes("exec agent-infra-worker-fixture-")) {
		assert.ok(exec !== -1);
		const secret = configFor(resources, "worker").secret;
		send([
			digest(Buffer.from(secret.data["configuration.mjs"], "base64")),
			digest(f.authority),
		]);
	} else if (
		cmd.includes("apply --server-side --field-manager=deploy-executor")
	) {
		const log = JSON.parse(readFileSync(0, "utf8"));
		const output = gunzipSync(
			Buffer.from(log.data["output.log.gz"], "base64"),
		).toString();
		if (
			output.includes("The original administrator may now revoke") &&
			!existsSync(join(f.root, "forward-revoked"))
		) {
			const { instance } = await openApi(f);
			try {
				const response = await instance.app.request(
					new URL(
						requestPath(f.declaration.oldCodexId, "revoke-automatic"),
						origin,
					),
					{
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ schemaVersion: 1 }),
					},
				);
				assert.equal(response.status, 202);
				trace(f, "administrator revoke");
				writeFileSync(join(f.root, "forward-revoked"), "");
			} finally {
				await instance.close();
			}
		}
	} else {
		const resource =
			get < 0
				? undefined
				: resources.find(
						(row) =>
							row.kind.toLowerCase() === args[get + 1]?.toLowerCase() &&
							row.metadata.name === args[get + 2],
					);
		if (resource) send(toLive(resource));
		else if (!args.includes("--ignore-not-found")) return 88;
	}
	return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [config, tool, ...args] = process.argv.slice(2);
	process.exitCode = await runCommand(read(config), tool, args);
}
