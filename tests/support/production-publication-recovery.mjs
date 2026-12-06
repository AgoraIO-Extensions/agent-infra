import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { stringify } from "yaml";
import {
	pack,
	preflightCapacityInputSha256,
} from "../../deploy/ack/preflight-results.ts";
import { baselineFiles } from "../../deploy/ack/secret-baseline.ts";

export const templates = ["claude", "codex", "opencode", "pi"];
export const recoveryReference = "7001/2";
const repository = { id: 1000, full_name: "AgoraIO-Extensions/agent-infra" };
const origin = "https://agent-infra-template-publication.agent-infra.svc";
const digest = (text) => createHash("sha256").update(text).digest("hex");
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64");
const json = (path, value) => writeFileSync(path, JSON.stringify(value));
const selector = {
	"app.kubernetes.io/name": "agent-infra",
	"app.kubernetes.io/component": "platform-api",
};

export function createRecoveryFixture({
	root,
	baseline,
	current,
	liveConfiguration,
	clusterBaseline,
	helmCommit,
	executor,
	administrator = false,
}) {
	const planner = new URL(
		"../../deploy/ack/template-publication-deploy.ts",
		import.meta.url,
	);
	const plannerSha = execFileSync(
		"git",
		["hash-object", "--no-filters", planner.pathname],
		{ encoding: "utf8" },
	).trim();
	const run = 7001;
	const attempt = 2;
	const policy = {
		enabled: true,
		origin,
		secretRef: { name: "fixture-authority", key: "publications.json" },
		clusterTLS: { caConfigMapName: "fixture-ca", deployerPort: true },
		publicationIds: Object.fromEntries(
			templates.map((template) => [template, "next-" + template]),
		),
	};
	const baselineData = baselineFiles(baseline);
	json(clusterBaseline, {
		type: "Opaque",
		metadata: { resourceVersion: "1" },
		data: { "files.json": b64(baselineData) },
	});
	const files = {
		"worker/execution-capacity-profiles.json": b64({}),
		[`evidence/capacity/${digest("{}")}.json`]: b64({}),
	};
	const validationContext = {
		sourceCommit: current.source.sha,
		clusterUid: "fixture-cluster",
		namespace: "agent-infra",
		namespaceUid: "fixture-namespace",
		installationId: "fixture-installation",
	};
	const registrations = templates.map((templateId) => {
		const imageDigest =
			current.manifests["templates-amd64"].images[templateId].digest;
		const driver = templateId === "opencode" ? "acp" : templateId;
		const modelBinding = {
			templateId,
			imageDigest,
			driver,
			protocol:
				templateId === "codex"
					? "openai-responses-v1"
					: "anthropic-messages-v1",
		};
		return {
			templateId,
			imageDigest,
			modelBinding,
			configurationRevision: "revision-" + templateId,
		};
	});
	const expectedRefs = {};
	for (const registration of registrations) {
		const { templateId, imageDigest, modelBinding, configurationRevision } =
			registration;
		const candidate = {
			schemaVersion: 1,
			templateId,
			sourceCommit: validationContext.sourceCommit,
			imageDigest,
			driver: modelBinding.driver,
			configurationRevision,
			status: "passed",
			evidenceKind: "real-runtime-model",
			executionId: "fixture-execution",
			modelId: "fixture-model",
			validatedAt: 100,
			validUntil: 1_000,
		};
		const validation = {
			schemaVersion: 2,
			kind: "adopted-template-validation",
			candidate,
			adoption: {
				adoptedAt: 500,
				candidatePayloadSha256: digest(JSON.stringify(candidate)),
				provenance: {
					candidateFileSha256: "b".repeat(64),
					preflightFileSha256: "c".repeat(64),
				},
				target: validationContext,
			},
		};
		const readiness = digest(JSON.stringify([modelBinding, validation]));
		expectedRefs[templateId] =
			"template-" +
			digest(JSON.stringify({ registration, validation: readiness }));
		const name = `template-validation-${templateId}.json`;
		liveConfiguration.api[name] = b64(validation);
		files[`api/${name}`] = liveConfiguration.api[name];
		for (const artifact of ["preflight", "candidate"])
			files[`evidence/template-validation/${templateId}/${artifact}.json`] =
				b64({});
	}
	const release = {
		...current,
		environmentCommit: helmCommit,
		secretBaselineReleaseScoped: false,
		secretBaselineSha256: digest(
			JSON.stringify(
				Object.keys(baselineData)
					.sort()
					.map((path) => [path, baselineData[path]]),
			),
		),
	};
	const after = {
		deploymentRelease: release,
		automaticTemplatePublication: policy,
		configuration: liveConfiguration,
		deploymentPreflightResults: pack(
			{
				source: current.source.sha,
				capacity: preflightCapacityInputSha256(Buffer.from("{}")),
				files,
			},
			[],
		),
	};
	if (administrator) {
		after.publicationAdminIngress = {
			publicationIds: Object.values(policy.publicationIds),
		};
		liveConfiguration.api["configuration.mjs"] = b64({ projected: true });
	}
	const before = {
		automaticTemplatePublication: {
			...policy,
			publicationIds: Object.fromEntries(
				templates.map((template) => [template, "prior-" + template]),
			),
		},
		imageCaches: {
			images: templates.map(
				(template) =>
					`registry.test/agent-runtime-${template}@sha256:${"a".repeat(64)}`,
			),
		},
	};
	const resource = (kind, name, fields) => ({
		apiVersion:
			administrator && kind === "Deployment"
				? "apps/v1"
				: administrator && kind === "Ingress"
					? "networking.k8s.io/v1"
					: "v1",
		kind,
		metadata: { namespace: "agent-infra", name },
		...fields,
	});
	const workloads = ["api", "worker", "web"].map((component) => {
		const volumeName = component + "-configuration";
		const name = component === "web" ? "web" : "platform-" + component;
		const key = { api: "platformApi", worker: "platformWorker", web: "web" }[
			component
		];
		const { repository, digest } =
			current.manifests["platform-amd64"].images[key];
		const containers = [{ name, image: `${repository}@${digest}` }];
		if (component !== "web")
			containers[0].volumeMounts = [
				{ name: volumeName, mountPath: "/app/deployment", readOnly: true },
			];
		if (component === "api")
			containers[0].env = [
				{
					name: "PLATFORM_DATABASE_URL",
					valueFrom: { secretKeyRef: { name: "fixture-database", key: "url" } },
				},
				{
					name: "PLATFORM_API_CONFIGURATION_MODULE",
					value: "file:///app/deployment/configuration.mjs",
				},
			];
		if (component === "api")
			containers.push({
				name: "publication-tls",
				image: "nginx:stable",
				ports: [
					{ name: "publication-tls", containerPort: 8443 },
					{ name: "pub-deploy", containerPort: 8444 },
				],
			});
		return resource("Deployment", "agent-infra-" + component, {
			spec: {
				replicas: component === "api" ? 2 : 1,
				selector: { matchLabels: selector },
				template: {
					metadata: { labels: selector },
					spec: {
						containers,
						...(component === "worker" && {
							nodeSelector: { "agora.io/compute": "eci" },
							serviceAccountName: "fixture-worker",
						}),
						...(component !== "web" && {
							volumes: [
								{
									name: volumeName,
									secret: { secretName: "fixture-" + component },
								},
							],
						}),
					},
				},
			},
		});
	});
	const resources = [
		...workloads,
		resource("Secret", "fixture-api", {
			immutable: true,
			data: liveConfiguration.api,
		}),
		resource("Secret", "fixture-worker", {
			immutable: true,
			data: liveConfiguration.worker,
		}),
		resource("Service", "agent-infra-template-publication", {
			spec: {
				selector,
				type: "ClusterIP",
				ports: [
					{ name: "https", port: 443, targetPort: "publication-tls" },
					{ name: "deploy-https", port: 4443, targetPort: "pub-deploy" },
				],
			},
		}),
		resource("ConfigMap", "agent-infra-publication-proxy", {
			data: { "nginx.conf": "http {\n  server { listen 8444 ssl; }\n}\n" },
			metadata: {
				namespace: "agent-infra",
				name: "agent-infra-publication-proxy",
				annotations: {
					"agent-infra.agora.io/template-publication-config": b64(policy),
				},
			},
		}),
	];
	if (administrator) {
		const adminName = "agent-infra-publication-admin-111111111111";
		const web = workloads[2];
		web.spec.template.spec.volumes = [
			{ name: "publication-admin", configMap: { name: adminName } },
		];
		const adminPaths = after.publicationAdminIngress.publicationIds.flatMap(
			(id) =>
				["prepare", "revoke"].map(
					(action) =>
						`/internal/ops/standard-template-releases/${id}/${action}-automatic`,
				),
		);
		resources.push(
			resource("ConfigMap", adminName, {
				immutable: true,
				data: {
					"admin.conf": adminPaths
						.map(
							(path) =>
								`location = ${path} {\n  if ($request_uri != "${path}") { return 404; }\n}`,
						)
						.join("\n"),
				},
			}),
			resource("Ingress", "agent-infra-publication-admin", {
				spec: {
					rules: [
						{
							host: "fixture.invalid",
							http: {
								paths: adminPaths.map((path) => ({
									path,
									pathType: "Exact",
									backend: {
										service: {
											name: "agent-infra-web",
											port: { number: 8081 },
										},
									},
								})),
							},
						},
					],
				},
			}),
		);
	}
	const manifest = resources
		.map((row) =>
			stringify(row, {
				defaultStringType: "QUOTE_DOUBLE",
				defaultKeyType: "PLAIN",
				lineWidth: 0,
			}),
		)
		.join("---\n");
	assert.match(
		manifest,
		/^    agent-infra\.agora\.io\/template-publication-config: "/mu,
	);
	const when = (minute) =>
		`2026-01-01T00:${String(minute).padStart(2, "0")}:00Z`;
	const summary = (version, config, status) => ({
		version,
		config,
		name: "agent-infra",
		namespace: "agent-infra",
		manifest,
		info: { status, last_deployed: when(5) },
		hooks: [
			{
				name: "agent-infra-smoke",
				events: ["test"],
				last_run: {
					phase: "Succeeded",
					started_at: when(6),
					completed_at: when(7),
				},
			},
		],
	});
	const workflow = { id: 91, path: ".github/workflows/deploy-production.yml" };
	const nativeRun = {
		id: run,
		run_attempt: attempt,
		status: "completed",
		conclusion: "failure",
		head_sha: executor,
		workflow_id: workflow.id,
		path: workflow.path,
		event: "workflow_dispatch",
		head_branch: "main",
		display_title: "workflow_dispatch | deploy-production | deploy",
		repository,
		head_repository: repository,
	};
	const jobs = [
		["Plan", "success", ["Plan", "Upload plan receipt"]],
		[
			"candidate / candidate",
			"success",
			["Admit release from its verified manifests", "Upload Release Candidate"],
		],
		["Approve", "success", ["Record approval"]],
		[
			"Apply",
			"failure",
			["Download trusted executor code", "Upload apply receipt"],
		],
	].map(([name, conclusion, steps], index) => ({
		name,
		conclusion,
		id: 500 + index,
		run_id: run,
		run_attempt: attempt,
		head_sha: executor,
		status: "completed",
		started_at: when(1),
		completed_at: when(12),
		steps: steps.map((name) => ({ name, conclusion: "success" })),
	}));
	const approval = { required: true, reasons: ["migrations-pending"] };
	const common = {
		schemaVersion: 1,
		kind: "agent-infra-production-deploy",
		command: "deploy",
		run: { id: String(run), attempt: String(attempt) },
		helmCommit,
		sourceSha: current.source.sha,
		version: release.version,
		preflight: "reuse",
		publication: {
			runId: current.source.releaseRun,
			attempt: current.source.attempt,
		},
		revisionBefore: 111,
		images: {
			passed: true,
			images: Object.values(current.manifests).flatMap((m) =>
				Object.values(m.images).map((image) => ({
					name: image.repository.split("/").at(-1),
					digest: image.digest,
					status: "present",
				})),
			),
		},
	};
	const name = "deploy-log-7001-2-apply";
	const log = gzipSync(
		[
			"$ deploy.sh prod deploy",
			"TEST SUITE:     agent-infra-smoke",
			"Last Started:   time",
			"Last Completed: time",
			"Phase:          Succeeded",
			"PRODUCTION_PUBLICATION_CHANNEL_UNAVAILABLE",
			"",
		].join("\n"),
	).toString("base64");
	const artifacts = {};
	for (const [index, [stem, member, receipt]] of [
		[
			"deploy-plan-receipt",
			"deploy-receipt.json",
			{
				...common,
				phase: "plan",
				passed: true,
				approval,
				steps: [{ name: "gate", exitCode: 0 }],
			},
		],
		[
			"deploy-apply-receipt",
			"deploy-receipt.json",
			{
				...common,
				phase: "apply",
				passed: false,
				approval: { ...approval, approved: true },
				steps: [{ name: "deploy", exitCode: 2 }],
				revisionAfter: 112,
				log: name,
				logNamespace: "agent-infra-deployer",
				error:
					"DEPLOY_STEP_FAILED: deploy failed; see the command output Secret",
			},
		],
		[
			"release-candidate-production",
			"release-candidate.json",
			{
				target: "production",
				status: "queued",
				sourceSha: current.source.sha,
				writerRun: run,
				writerAttempt: attempt,
			},
		],
	].entries()) {
		const id = index + 80;
		const dir = join(root, "artifact-" + id);
		mkdirSync(dir);
		json(join(dir, member), receipt);
		const archive = join(root, id + ".zip");
		execFileSync("zip", ["-q", "-j", archive, join(dir, member)]);
		const bytes = readFileSync(archive);
		artifacts[stem + "-" + attempt] = {
			id,
			name: stem + "-" + attempt,
			expired: false,
			size_in_bytes: bytes.length,
			digest: "sha256:" + digest(bytes),
			workflow_run: {
				id: run,
				head_sha: executor,
				head_branch: "main",
				repository_id: repository.id,
				head_repository_id: repository.id,
			},
		};
	}
	const ready = workloads[0].spec.template.spec;
	const pods = [1, 2].map((index) => ({
		metadata: {
			name: "agent-infra-api-fixture-" + index,
			namespace: "agent-infra",
		},
		spec: ready,
		status: { conditions: [{ type: "Ready", status: "True" }] },
	}));
	const records = templates.map((id, index) => ({
		binding: {
			schemaVersion: 1,
			publicationId: "next-" + id,
			templateId: id,
			targetImageDigest: current.manifests["templates-amd64"].images[id].digest,
			catalogRevision: "revision-" + id,
			deploymentRef: "fixture-installation",
			validationRef: expectedRefs[id],
			servicePrincipalRef: "fixture-service",
			authorizationRevision: "fixture-authority",
			expiresAt: "2099-01-01T00:00:00.000Z",
			expectedPreviousPublicationId: "prior-" + id,
			operatorIds: [],
		},
		keyBase64: Buffer.alloc(32, index + 97).toString("base64"),
		issuer: "fixture",
		keyVersion: "fixture-v1",
	}));
	for (const {
		metadata: { name },
	} of pods) {
		const mount = join(root, name);
		const db = join(mount, "platform-store", "node_modules", "postgres");
		mkdirSync(db, { recursive: true });
		json(join(mount, "platform-store", "package.json"), {});
		copyFileSync(
			new URL("./production-publication-reader-db.cjs", import.meta.url),
			join(db, "index.js"),
		);
		copyFileSync(
			new URL("./production-publication-reader-config.mjs", import.meta.url),
			join(mount, "configuration.mjs"),
		);
		json(
			join(mount, "registrations.json"),
			registrations.map((registration) => ({
				...registration,
				validationContext,
			})),
		);
		for (const templateId of templates) {
			const file = `template-validation-${templateId}.json`;
			writeFileSync(
				join(mount, file),
				Buffer.from(liveConfiguration.api[file], "base64"),
			);
		}
	}
	const stateFile = join(root, "publication-state.json");
	json(
		stateFile,
		Object.fromEntries(
			templates.map((id) => [
				"next-" + id,
				id === "claude" ? "completed" : "prepared",
			]),
		),
	);
	const fixture = join(root, "publication-fixture.json");
	const admin = administrator
		? {
				declaration: {
					schemaVersion: 1,
					originalRunAttempt: "7001/2",
					failedResumeRunAttempt: "7002/1",
					expectedDeployedRevision: 112,
					adoptedEnvironmentSha: helmCommit,
					appSourceSha: current.source.sha,
					sdkDigest: current.manifests["templates-amd64"].images.codex.digest,
					replaceCompletedAdminId: "next-claude",
					newCodexId: "next-codex-r2",
				},
			}
		: undefined;
	if (admin) {
		const member = join(root, "deploy-receipt.json");
		json(member, {
			schemaVersion: 1,
			kind: "agent-infra-production-deploy",
			command: "deploy",
			phase: "plan",
			passed: false,
			run: { id: "7002", attempt: "1" },
			sourceSha: current.source.sha,
			recovery: {
				original: {
					executor,
					artifacts: Object.values(artifacts).map(({ id, digest }) => ({
						id,
						digest,
					})),
				},
				helm: { to: 112 },
				publications: [],
				verify: "not-run",
			},
		});
		const archive = join(root, "83.zip");
		execFileSync("zip", ["-q", "-j", archive, member]);
		const bytes = readFileSync(archive);
		admin.artifact = {
			...artifacts["deploy-plan-receipt-2"],
			id: 83,
			name: "deploy-plan-receipt-1",
			size_in_bytes: bytes.length,
			digest: "sha256:" + digest(bytes),
			workflow_run: {
				...artifacts["deploy-plan-receipt-2"].workflow_run,
				id: 7002,
			},
		};
	}
	json(fixture, {
		root,
		after,
		before: summary(111, before, "superseded"),
		deployed: summary(112, after, "deployed"),
		workflow,
		nativeRun,
		jobs,
		plannerSha,
		artifacts,
		resources,
		pods,
		records,
		stateFile,
		log: { data: { "output.log.gz": log } },
		admin,
	});
	const remote = new URL(
		"./production-publication-recovery-command.mjs",
		import.meta.url,
	).pathname;
	const http = new URL(
		"./production-publication-recovery-fetch.mjs",
		import.meta.url,
	).pathname;
	const adminCommand = new URL(
		"./production-publication-admin-command.mjs",
		import.meta.url,
	).pathname;
	const actual = (file) =>
		readFileSync(join(root, file), "utf8").trim().split("\n").filter(Boolean);
	return {
		after,
		wrap: (name, body) =>
			!["git", "gh", "helm", "kubectl"].includes(name)
				? body
				: `${admin ? `node ${JSON.stringify(adminCommand)} ${JSON.stringify(fixture)} ${name} "$@"\nrc=$?\n[[ "$rc" == 88 ]] || exit "$rc"\n` : ""}node ${JSON.stringify(remote)} ${JSON.stringify(fixture)} ${name} "$@"\nrc=$?\n[[ "$rc" == 88 ]] || exit "$rc"\n${body}`,
		env: { NODE_OPTIONS: "--import=" + http, RECOVERY_FIXTURE: fixture },
		httpCalls: () => actual("publication-http.log"),
		readerCalls: () =>
			actual("publication-reader.log").map((line) => JSON.parse(line)),
		mountedValidation: (index, template) =>
			join(
				root,
				`agent-infra-api-fixture-${index}`,
				`template-validation-${template}.json`,
			),
	};
}
