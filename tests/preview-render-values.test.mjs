import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";
import {
	databaseInitialization,
	previewDatabaseInitializationScript,
} from "../deploy/ack/database-initialization.ts";
import {
	pack,
	previewClaudePaseoBindingFromArchive,
} from "../deploy/ack/preflight-results.ts";
import { renderPreviewChart } from "../deploy/ack/preview-chart.ts";
import { restoreClaudePaseoWithdrawalArchive } from "../deploy/ack/preview-claude-paseo-withdrawal.ts";
import {
	parsePreviewConfigurationPackage,
	provisionPreviewConfigurationPackage,
} from "../deploy/ack/preview-configuration-package.ts";
import { p3PackageStage, p3Stages } from "../deploy/ack/preview-p3-sequence.ts";
import { renderPreviewValues } from "../deploy/ack/preview-render-values.ts";
import { previewSingleAgentRelease } from "../deploy/ack/preview-single-agent.ts";
import { updateSlot } from "../deploy/ack/preview-slot-writer.ts";
import { measurePreviewTemplatePreflight } from "../deploy/ack/preview-template-preflight.ts";
import {
	verifyLivePreviewClaudePaseo,
	verifyPreviewClaudePaseoTarget,
	verifyPreviewWorkers,
} from "../deploy/ack/preview-verify.ts";
import { productionPublicationWorkerValues } from "../deploy/ack/production-evaluation-input.ts";
import {
	readSingleAgentTemplateValidationInput,
	templatePreflightValidationReceipt,
} from "../deploy/ack/template-validation.mjs";
import {
	adoptTemplateValidationV2,
	assertPaseoStdioBrowserScopeV1,
	parseClaudePaseoCandidateBindingV1,
	parsePaseoStdioCandidateBindingV1,
	readClaudePaseoCandidateBindingV1,
	resolveClaudePaseoCandidateModelBindingV1,
} from "../packages/model-catalog/dist/index.mjs";
import { workloadResourceConfigurationHashV1 } from "../packages/platform-core/src/workload-resource-configuration.ts";
import { p3Release } from "./support/p3-preview-release.mjs";

const chart = fileURLToPath(new URL("../deploy/ack/chart/", import.meta.url));
const sha = "b".repeat(40);
const digest = "sha256:" + "a".repeat(64);
const uid = "12345678-abcd-1234-abcd-123456abcdef";
const installationId = "abcd1234-abcd-1234-abcd-123456abcdef";
const templateIds = ["codex", "claude", "opencode", "pi"];
function fixture(t, id, base = "registry.example/preview-project/agent-infra") {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "preview-render-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const namespace = "agent-infra-preview-" + id;
	const target = base + "/preview/" + id;
	const config = (path, value) => {
		const file = join(root, path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			typeof value === "string" ? value : JSON.stringify(value),
			{ mode: 0o600 },
		);
		return file;
	};
	const material = (path, value) =>
		config(".secrets/" + id + "/" + path, value);
	const lane = {
		environment: id,
		namespace,
		release: "agent-infra",
		cluster: { kubeSystemUid: uid },
		images: {
			pullPrefix: base,
			releasePullPrefix: target,
			pullSecret: "registry-creds",
			retainedTemplateReleases: [],
		},
		standardTemplateRegistry: {
			repositories: templateIds.map(
				(template) =>
					`${base.slice(base.indexOf("/") + 1)}/agent-runtime-${template}`,
			),
		},
	};
	const setLane = (value) => config("environments/" + id + "/lane.json", value);
	setLane(lane);
	const installation = {
		schemaVersion: 1,
		environment: id,
		namespace,
		namespaceUid: uid,
		installationId,
	};
	const release = {
		source: {
			repository: "AgoraIO-Extensions/agent-infra",
			sha,
			previewSlot: id,
		},
		manifests: Object.fromEntries(
			Object.entries({
				"platform-amd64": {
					web: "web",
					platformApi: "platform-api",
					platformWorker: "platform-worker",
					enterpriseDirectorySync: "enterprise-directory-sync",
				},
				"runtime-host": {
					runtimeHost: "agent-runtime-host",
					customBase: "custom-agent-base",
				},
				"templates-amd64": Object.fromEntries(
					templateIds.map((name) => [name, "agent-runtime-" + name]),
				),
			}).map(([family, images]) => [
				family,
				{
					schemaVersion: 1,
					commitSha: sha,
					platform: "linux/amd64",
					images: Object.fromEntries(
						Object.entries(images).map(([role, name]) => [
							role,
							{
								repository: "ghcr.io/agoraio-extensions/agent-infra/" + name,
								digest,
							},
						]),
					),
				},
			]),
		),
	};
	material("material/installation.json", installation);
	material("secrets.json", {
		items: { "slot-marker": { keys: { value: "material/marker" } } },
	});
	material("material/marker", id);
	for (const role of ["api", "worker"]) {
		material("config/" + role + "/oidc.json", {
			corporationId: "fixture-corporation",
		});
		const configured = templateIds
			.map(
				(template) =>
					"const " +
					template +
					' = "@@IMAGE_' +
					template.toUpperCase() +
					'_DIGEST@@";',
			)
			.join("\n");
		const worker =
			role === "worker"
				? "\nconst templateModelBindings=" +
					JSON.stringify(
						templateIds.map((templateId) => ({
							templateId,
							imageRepository:
								base + "@@IMAGE_PREVIEW_PATH@@/agent-runtime-" + templateId,
							imageDigest: "@@IMAGE_" + templateId.toUpperCase() + "_DIGEST@@",
						})),
					) +
					';\nconst runtime = "@@IMAGE_RUNTIME_HOST_DIGEST@@";\nconst worker = {skillDeliveryImage:"' +
					base +
					'@@IMAGE_PREVIEW_PATH@@/platform-worker@@@IMAGE_WORKER_DIGEST@@"};'
				: "";
		material(
			"config/" + role + "/configuration.mjs",
			configured + worker + '\nconst id = "@@AGENT_INFRA_NAMESPACE_UID@@";\n',
		);
	}
	const slot = { laneRoot: root, id, kubeconfig: join(root, "kubeconfig") };
	return {
		config,
		installation,
		lane,
		material,
		namespace,
		release,
		root,
		setLane,
		slot,
		target,
	};
}

function roleInitializationFixture(f) {
	const postgresInitializationSecret = "approved-postgres-init";
	const sqlPath = "material/postgres-initialization.sql";
	const initFile = "01-roles.sql";
	const adminRole = "agent_infra";
	const pg = "agent-infra-postgres";
	const runtimeRole = "directory_runtime";
	const platformUrl =
		"postgresql://platform:fixture-platform-password@" + pg + "/platform";
	const directoryMigrationUrl =
		"postgresql://directory_migration:fixture-migration%40password%25@" +
		pg +
		"/directory";
	const directoryUrl =
		"postgresql://" +
		runtimeRole +
		":fixture-runtime-password@" +
		pg +
		"." +
		f.namespace +
		".svc/directory";
	const { sql } = databaseInitialization({
		namespace: f.namespace,
		installationId,
		adminRole,
		platformUrl,
		directoryMigrationUrl,
		directoryUrl,
	});
	const generated = previewDatabaseInitializationScript(
		sql,
		installationId,
		adminRole,
	);
	const adminSecret = "fixture-db-admin";
	const database = "fixture-db-platform";
	const directoryDatabase = "fixture-db-directory";
	const directoryMigrationDatabase = "fixture-db-directory-migration";
	const values = {
		chartSecrets: { enabled: true },
		postgres: {
			enabled: true,
			adminUser: adminRole,
			adminSecret,
			initializationSecret: postgresInitializationSecret,
		},
		migrations: { enabled: true },
		secrets: { database, directoryDatabase, directoryMigrationDatabase },
		directory: { runtimeDatabaseRole: runtimeRole },
	};
	f.config(`environments/${f.slot.id}/deploy-materials.json`, {
		files: { [sqlPath]: "role-passwords" },
	});
	const materials = [
		[postgresInitializationSecret, initFile, sqlPath, generated],
		[adminSecret, "password", "material/db-admin", "fixture-admin-password"],
		[database, "url", "material/db-platform", platformUrl],
		[directoryDatabase, "url", "material/db-directory", directoryUrl],
		[
			directoryMigrationDatabase,
			"url",
			"material/db-directory-migration",
			directoryMigrationUrl,
		],
	];
	f.material("secrets.json", {
		items: Object.fromEntries(
			materials.map(([secret, key, path]) => [
				secret,
				{ keys: { [key]: path } },
			]),
		),
	});
	for (const [, , path, value] of materials) f.material(path, value);

	return {
		postgresInitializationSecret,
		initFile,
		values,
		pg,
		adminSecret,
		database,
		directoryDatabase,
		directoryMigrationDatabase,
		platformUrl,
		directoryUrl,
		directoryMigrationUrl,
	};
}

test("the rendered single Agent publication uses the selected installation's PostgreSQL identifiers", async (t) => {
	const f = fixture(t, "p1");
	const host = "preview.example.test";
	f.setLane({
		...f.lane,
		productionHosts: ["prod.example.test"],
		standardTemplateRegistry: {
			...f.lane.standardTemplateRegistry,
			endpoint: "https://registry.example",
			imageReferencePrefix: "registry.example",
			authentication: {
				realm: "https://registry.example/token",
				service: "fixture",
			},
			credentialsSecretRef: {
				name: "registry-reader",
				key: "credentials.json",
			},
		},
	});
	const role = "historical_application";
	const database = "historical_platform_data";
	const admin = "historical_pg_admin";
	const dbUrl = `postgresql://${role}:fixture-password@agent-infra-postgres.${f.namespace}.svc:5432/${database}?sslmode=require`;
	const record = {
		sourceSha: sha,
		binding: {
			schemaVersion: 1,
			revision: "publication-1",
			operatorIds: [uid],
			target: {
				schemaVersion: 1,
				releaseId: "release-preview",
				agentId: "original-agent",
				templateId: "claude",
				expectedConfigurationRevision: 1,
				expectedImageDigest: "sha256:" + "f".repeat(64),
				targetImageDigest: digest,
			},
		},
	};
	const operatorPath = f.config(
		"environments/p1/operator/single-agent-template-release.json",
		record,
	);
	f.config("values-p1.yaml", {});
	f.config("values-generic-chart-p1.yaml", {
		chartSecrets: { enabled: true },
		configuration: { enabled: true },
		postgres: { enabled: true, adminUser: admin, adminSecret: "db-admin" },
		secrets: { database: "db-app" },
	});
	const certificate = {
		publicOrigin: "https://" + host,
		ingress: {
			host,
			enabled: true,
			className: "nginx",
			tlsSecret: "fixture-tls",
		},
		certificates: [
			{
				name: "fixture-tls",
				secretName: "fixture-tls",
				dnsNames: [host],
				clusterIssuer: "fixture",
			},
		],
	};
	const certificateFile = "environments/p1/certificate.json";
	f.config(certificateFile, certificate);
	f.material("secrets.json", {
		items: {
			"db-app": { keys: { url: "app-url" } },
			"db-admin": { keys: { password: "admin-password" } },
		},
	});
	f.material("app-url", dbUrl);
	f.material("admin-password", "fixture-admin-password");
	const helm = (args) =>
		execFileSync("helm", args, {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
	const branch = "historical-preview";
	const eventFile = f.config("event.json", {
		inputs: { slot: "p1", branch, source_sha: sha },
	});
	const releaseFile = f.config("release.json", {
		...f.release,
		source: { ...f.release.source, branch },
	});
	const provenance = updateSlot("values", f.namespace, "agent-infra", {
		GITHUB_WORKFLOW_REF:
			"AgoraIO-Extensions/agent-infra/.github/workflows/deploy-preview.yml@refs/heads/main",
		GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_RUN_ID: "42",
		GITHUB_RUN_ATTEMPT: "1",
		GITHUB_EVENT_PATH: eventFile,
		AGENT_INFRA_RELEASE_FILE: releaseFile,
		AGENT_INFRA_KUBECONFIG: "fixture",
	});
	assert.equal(Object.hasOwn(provenance.previewSlot, "slot"), false);
	const render = () =>
		renderPreviewChart({
			slot: f.slot,
			release: f.release,
			chart,
			work: f.root,
			ingressClassName: "nginx",
			skillHubEnabled: false,
			provenance,
			kube: () => JSON.stringify({ serverVersion: { gitVersion: "v1.36.0" } }),
			helm,
		});
	const rendered = await render();
	const assertInvalid = (broken) =>
		assert.rejects(
			previewSingleAgentRelease(
				f.slot,
				broken,
				helm,
				() => assert.fail("Unapproved database write"),
				false,
			),
			/PREVIEW_SINGLE_AGENT_RELEASE_INVALID/u,
		);
	// A higher precedence private overlay reaches the actual Helm mount.
	const replacedTarget = Buffer.from(
		JSON.stringify({
			...record.binding.target,
			agentId: "another-fixture-agent",
		}),
	).toString("base64");
	for (const configuration of [
		{ api: { "standard-template-target.json": replacedTarget } },
		{ api: { "standard-template-release.json": replacedTarget } },
		{ enabled: false },
	]) {
		f.config(certificateFile, { ...certificate, configuration });
		await assertInvalid(await render());
	}
	f.config(certificateFile, {
		...certificate,
		deploymentRelease: { source: { sha: "f".repeat(40), previewSlot: "p1" } },
	});
	await assert.rejects(render(), /PREVIEW_CHART_INPUT_INVALID/u);
	f.config(certificateFile, certificate);

	for (const invalidUrl of [
		dbUrl.replace(f.namespace, "agent-infra-preview-p5"),
		dbUrl.replace("agent-infra-postgres", "another-service"),
		dbUrl.replace(":5432/", ":5433/"),
		dbUrl.replace(":5432/", ":5432,another-service:5432/"),
		dbUrl.replace(database, "%70latform"),
		dbUrl + "&host=foreign.example",
		dbUrl + "&sslmode=disable",
		dbUrl + "&options=-csearch_path%3Dpublic",
	]) {
		const broken = structuredClone(rendered);
		const bytes = Buffer.from(invalidUrl).toString("base64");
		broken.values.values.chartSecrets.items["db-app"].data.url = bytes;
		broken.documents.find(
			(object) => object.kind === "Secret" && object.metadata.name === "db-app",
		).data.url = bytes;
		await assertInvalid(broken);
	}
	for (const mutate of [
		(item) => {
			const api = item.documents.find(
				(object) =>
					object.kind === "Deployment" &&
					object.metadata.name === "agent-infra-api",
			);
			const name = api.spec.template.spec.volumes.find(
				(volume) => volume.name === "api-configuration",
			).secret.secretName;
			item.documents.find((object) => object.metadata.name === name).data[
				"standard-template-target.json"
			] = "ZGlmZmVyZW50";
		},
		(item) => {
			const api = item.documents.find(
				(object) =>
					object.kind === "Deployment" &&
					object.metadata.name === "agent-infra-api",
			);
			const volume = api.spec.template.spec.volumes.find(
				(volume) => volume.name === "api-configuration",
			);
			volume.secret.items = [
				{ key: "configuration.mjs", path: "configuration.mjs" },
			];
		},
		(item) => {
			item.documents.find(
				(object) =>
					object.kind === "Service" &&
					object.metadata.name === "agent-infra-postgres",
			).spec.ports[0].port = 5433;
		},
		(item) => {
			item.documents.find(
				(object) =>
					object.kind === "Secret" && object.metadata.name === "db-app",
			).data.url = "ZGlmZmVyZW50";
		},
		(item) => {
			item.documents.find(
				(object) =>
					object.kind === "Secret" && object.metadata.name === "db-app",
			).metadata.namespace = "agent-infra-preview-p5";
		},
		(item) => {
			item.documents
				.find(
					(object) =>
						object.kind === "Deployment" &&
						object.metadata.name === "agent-infra-worker",
				)
				.spec.template.spec.containers.find(
					(container) => container.name === "platform-worker",
				)
				.env.find(
					(variable) => variable.name === "PLATFORM_DATABASE_URL",
				).valueFrom.secretKeyRef.name = "db-admin";
		},
		(item) => {
			item.documents
				.find(
					(object) =>
						object.kind === "StatefulSet" &&
						object.metadata.name === "agent-infra-postgres",
				)
				.spec.template.spec.containers.find(
					(container) => container.name === "postgres",
				)
				.env.find((variable) => variable.name === "POSTGRES_USER").value =
				"admin;bad";
		},
	]) {
		const broken = structuredClone(rendered);
		mutate(broken);
		await assertInvalid(broken);
	}
	let revision = 2;
	let manifest = rendered.manifest;
	let values = {
		...provenance,
		...rendered.values.values,
		configuration: { ...rendered.values.values.configuration, enabled: true },
		postgres: {
			...rendered.values.values.postgres,
			enabled: true,
			adminUser: admin,
			adminSecret: "db-admin",
		},
		chartSecrets: { ...rendered.values.values.chartSecrets, enabled: true },
		secrets: { database: "db-app" },
	};
	const readRelease = (args) => {
		if (args[0] === "history")
			return JSON.stringify([{ status: "deployed", revision }]);
		assert.equal(args[args.indexOf("--revision") + 1], String(revision));
		if (args[1] === "manifest") return manifest;
		assert.equal(args[1], "values");
		return JSON.stringify(values);
	};
	const commands = [];
	const kubectl = (args, sql) => {
		commands.push(args);
		assert.match(sql, /COMMIT;/u);
		return "";
	};
	const publication = await previewSingleAgentRelease(
		f.slot,
		rendered,
		readRelease,
		kubectl,
		false,
	);
	publication.verifyRender(rendered);
	publication.prepare(true);
	publication.publish();
	assert.equal(commands.length, 1);
	const [command] = commands;
	assert.deepEqual(command.slice(0, 7), [
		"-n",
		f.namespace,
		"exec",
		"-i",
		"agent-infra-postgres-0",
		"-c",
		"postgres",
	]);
	assert.equal(command[command.indexOf("-h") + 1], "/var/run/postgresql");
	assert.equal(command[command.indexOf("-U") + 1], admin);
	assert.equal(command[command.indexOf("-d") + 1], database);
	assert.ok(command.includes("application_role=" + role));
	assert.ok(command.includes("release_record=" + JSON.stringify(record)));
	assert.ok(!command.some((argument) => argument.includes("fixture-password")));
	const replacement = await previewSingleAgentRelease(
		f.slot,
		rendered,
		readRelease,
		kubectl,
		true,
	);
	replacement.prepare(false);
	assert.ok(
		commands
			.at(-1)
			.includes(
				"expected_registration=" +
					JSON.stringify({ sourceSha: sha, target: record.binding.target }),
			),
	);
	revision = 3;
	replacement.publish();
	assert.equal(commands.length, 3);
	const history = (args) =>
		args[0] === "history"
			? JSON.stringify([{ status: "deployed", revision: 2 }])
			: readRelease(args);
	revision = 2;
	for (const recoverable of [true, false]) {
		const observed = [];
		const recovering = await previewSingleAgentRelease(
			f.slot,
			rendered,
			history,
			(args) => {
				observed.push(args);
				if (args.includes("read_only=off") || !recoverable)
					throw Error("unknown result");
				return "";
			},
			false,
		);
		recovering.prepare(true);
		if (recoverable) recovering.publish();
		else
			assert.throws(
				() => recovering.publish(),
				/PREVIEW_SINGLE_AGENT_RELEASE_INVALID/u,
			);
		assert.equal(observed.length, 2);
		assert.ok(observed[0].includes("read_only=off"));
		assert.ok(observed[1].includes("read_only=on"));
		assert.ok(
			observed.every((args) =>
				args.includes("release_record=" + JSON.stringify(record)),
			),
		);
	}
	unlinkSync(operatorPath);
	const removed = await render();
	assert.equal(
		removed.values.values.configuration.api["standard-template-target.json"],
		undefined,
	);
	const originalManifest = manifest;
	manifest = manifest.replace(
		rendered.values.values.configuration.api["standard-template-target.json"],
		replacedTarget,
	);
	await assert.rejects(
		previewSingleAgentRelease(
			f.slot,
			removed,
			readRelease,
			() => assert.fail("An inconsistent previous mount cannot be revoked"),
			true,
		),
		/PREVIEW_SINGLE_AGENT_RELEASE_INVALID/u,
	);
	manifest = originalManifest;
	f.config(certificateFile, {
		...certificate,
		configuration: { api: { "standard-template-target.json": replacedTarget } },
	});
	const invalidRemoval = await render();
	await assert.rejects(
		previewSingleAgentRelease(
			f.slot,
			invalidRemoval,
			readRelease,
			() =>
				assert.fail("An inconsistent removal cannot revoke the registration"),
			true,
		),
		/PREVIEW_SINGLE_AGENT_RELEASE_INVALID/u,
	);
	f.config(certificateFile, certificate);

	const databaseOnly = helm([
		"template",
		"agent-infra",
		chart,
		...rendered.args,
		"--set",
		"bootstrap.databaseOnly=true",
	]);
	const originalValues = values;
	manifest = databaseOnly;
	values = { ...originalValues, bootstrap: { databaseOnly: true } };
	revision = 1;
	const stageRemoval = await previewSingleAgentRelease(
		f.slot,
		removed,
		readRelease,
		kubectl,
		true,
	);
	stageRemoval.prepare(false);
	assert.equal(commands.length, 3);
	manifest = removed.manifest;
	values = { ...originalValues, configuration: { enabled: true, api: {} } };
	revision = 2;
	stageRemoval.publish();
	assert.equal(commands.length, 3);
	manifest = databaseOnly;
	values = { ...originalValues, bootstrap: { databaseOnly: true } };
	revision = 1;
	writeFileSync(operatorPath, JSON.stringify(record), { mode: 0o600 });
	const stageRetry = await previewSingleAgentRelease(
		f.slot,
		rendered,
		readRelease,
		kubectl,
		true,
	);
	stageRetry.prepare(false);
	assert.equal(commands.length, 3);
	manifest = rendered.manifest;
	values = originalValues;
	revision = 2;
	stageRetry.publish();
	assert.equal(commands.length, 4);
	unlinkSync(operatorPath);
	const originalProvenance = values.previewSlot;
	values = { ...values, previewSlot: { ...originalProvenance, slot: "p2" } };
	await assert.rejects(
		previewSingleAgentRelease(
			f.slot,
			removed,
			readRelease,
			() => assert.fail("A different slot cannot be revoked"),
			true,
		),
		/PREVIEW_SINGLE_AGENT_RELEASE_INVALID/u,
	);
	values = { ...values, previewSlot: originalProvenance };
	const cleanup = await previewSingleAgentRelease(
		f.slot,
		removed,
		readRelease,
		kubectl,
		true,
	);
	cleanup.prepare(false);
	assert.ok(commands.at(-1).includes("release_record=null"));
	assert.ok(
		commands
			.at(-1)
			.includes(
				"expected_registration=" +
					JSON.stringify({ sourceSha: sha, target: record.binding.target }),
			),
	);
	values = {
		...values,
		configuration: { ...removed.values.values.configuration, enabled: true },
	};
	manifest = removed.manifest;
	revision = 3;
	cleanup.publish();
	assert.equal(commands.length, 5);
});

test("render rejects a Claude Paseo candidate for another installation", async (t) => {
	const f = fixture(t, "p2");
	f.release.source.releaseRun = 123;
	f.release.source.attempt = 1;
	f.material("config/worker/browser-conformance-candidate.json", {
		schemaVersion: 1,
		namespace: f.namespace,
		source: sha,
		releaseRun: 123,
		attempt: 1,
		userIds: ["candidate-user"],
		validUntil: Date.now() + 60_000,
		claudePaseo: {
			slot: "p2",
			clusterUid: uid,
			namespaceUid: uid,
			installationId: uid,
			agentId: "candidate-agent",
			configurationRevision: 3,
			templateId: "claude",
			transport: "paseo-sdk-pod",
			imageDigest: digest,
			browserDeclarationSha256: "c".repeat(64),
		},
	});
	await assert.rejects(
		renderPreviewValues(f.slot, f.release, { pending: true }),
		/PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID/,
	);
});

test("strict preview Helm renders a Worker-only scope and two matching role bindings, then removes both on rollback", async (t) => {
	const f = fixture(t, "p2");
	const host = "preview-p2.example.test";
	const ingressClassName = "p2-approved-nginx";
	f.setLane({
		...f.lane,
		productionHosts: ["prod.example.test"],
		standardTemplateRegistry: {
			...f.lane.standardTemplateRegistry,
			endpoint: "https://registry.example",
			imageReferencePrefix: "registry.example",
			authentication: {
				realm: "https://registry.example/token",
				service: "fixture",
			},
			credentialsSecretRef: {
				name: "registry-reader",
				key: "credentials.json",
			},
		},
	});
	f.config("values-p2.yaml", {
		ingress: { enabled: true, className: ingressClassName },
		configuration: { enabled: true },
		worker: { nativeMetadataGateway: { enabled: true } },
	});
	f.config("values-generic-chart-p2.yaml", {});
	f.config("environments/p2/certificate.json", {
		publicOrigin: `https://${host}`,
		ingress: { host, tlsSecret: "preview-tls" },
		certificates: [
			{
				name: "preview-tls",
				secretName: "preview-tls",
				dnsNames: [host],
				clusterIssuer: "test-issuer",
			},
		],
	});
	Object.assign(f.release.source, { releaseRun: 123, attempt: 1 });
	const scope = {
		schemaVersion: 1,
		namespace: f.namespace,
		source: sha,
		releaseRun: 123,
		attempt: 1,
		validUntil: Date.now() + 600_000,
		userIds: ["scope-user"],
	};
	const target = {
		slot: "p2",
		clusterUid: uid,
		namespaceUid: uid,
		installationId,
		agentId: "named-claude",
		configurationRevision: 3,
		templateId: "claude",
		transport: "paseo-sdk-pod",
		imageDigest: digest,
		browserDeclarationSha256: "c".repeat(64),
	};
	const rawScopeFile = f.material(
		"config/worker/browser-conformance-candidate.json",
		{ ...scope, claudePaseo: target },
	);
	const key = "claude-paseo-candidate-binding.json";
	const render = (options) =>
		renderPreviewChart({
			slot: f.slot,
			release: f.release,
			chart,
			work: f.root,
			ingressClassName,
			skillHubEnabled: false,
			options,
			helm: (args) =>
				execFileSync("helm", args, {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
				}),
			kube: () => JSON.stringify({ serverVersion: { gitVersion: "v1.36.0" } }),
		});
	const pending = await render({ pending: true });
	const context = {
		sourceCommit: sha,
		clusterUid: uid,
		namespace: f.namespace,
		namespaceUid: uid,
		installationId,
	};
	const measured = {
		templateId: "claude",
		sourceCommit: sha,
		imageDigest: digest,
		configurationRevision: "template-1",
		modelId: "test-model",
		executionId: "test-execution",
		validatedAt: Date.now(),
	};
	const validationFile = f.material("candidate-model.json", {
		...measured,
		schemaVersion: 1,
		driver: "claude",
		status: "passed",
		evidenceKind: "real-runtime-model",
		validUntil: measured.validatedAt + 600_000,
	});
	const preflightFile = f.material(
		"measurement.json",
		templatePreflightValidationReceipt({
			...measured,
			scope: "isolated-template-real-model",
			terminalStatus: "completed",
			modelFactSource: "protected-driver-journal",
			modelOperationCount: 1,
			transport: "paseo-sdk-pod",
			transportEvidence: "original-claude-driver-session",
			validationTarget: context,
		}),
	);
	const evidence = await readSingleAgentTemplateValidationInput(
		{
			schemaVersion: 1,
			sourceSha: sha,
			minValidityMs: 60_000,
			templates: [
				{
					templateId: "claude",
					driver: "claude",
					imageDigest: digest,
					configurationRevision: measured.configurationRevision,
					modelId: measured.modelId,
					transport: "paseo-sdk-pod",
					validationFile,
					preflightFile,
				},
			],
		},
		"claude",
		context,
	);
	const capacityBytes = Buffer.from(
		JSON.stringify({
			schemaVersion: 1,
			sourceCommit: sha,
			imageDigest: digest,
			transport: target.transport,
			scope: "ack-runtime-capacity",
			terminalStatus: "completed",
			replyMatched: true,
			modelOperationCount: 1,
			completedAt: measured.validatedAt,
		}),
	);
	const capacityHash = createHash("sha256").update(capacityBytes).digest("hex");
	const candidateBinding = Buffer.from(
		JSON.stringify({
			schemaVersion: 1,
			target,
			scope,
			imageRepository: `${f.target}/agent-runtime-claude`,
			validation: adoptTemplateValidationV2({
				...evidence,
				context,
				adoptedAt: Date.now(),
			}),
			preflight: evidence.preflightBytes.toString("base64"),
			capacity: {
				schemaVersion: 1,
				imageDigest: digest,
				resourceProfileRef: "fixture",
				resourceConfigurationHash: "a".repeat(64),
				maximumConcurrentExecutions: 1,
				conformanceEvidenceHash: capacityHash,
			},
		}),
	).toString("base64");
	assert.equal(pending.values.values.configuration.api[key], undefined);
	await assert.rejects(render({}), /PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID/);
	const baseline = Buffer.from("{}").toString("base64");
	const files = Object.fromEntries(
		templateIds.flatMap((id) => [
			[`api/template-validation-${id}.json`, baseline],
			[`evidence/template-validation/${id}/candidate.json`, baseline],
			[`evidence/template-validation/${id}/preflight.json`, baseline],
		]),
	);
	Object.assign(files, {
		"worker/execution-capacity-profiles.json": baseline,
		[`api/${key}`]: candidateBinding,
		[`worker/${key}`]: candidateBinding,
		"evidence/claude-paseo/candidate.json":
			evidence.candidateBytes.toString("base64"),
		"evidence/claude-paseo/preflight.json":
			evidence.preflightBytes.toString("base64"),
		[`evidence/capacity/${capacityHash}.json`]:
			capacityBytes.toString("base64"),
	});
	const snapshot = { source: sha, capacity: "a".repeat(64), files };
	assert.throws(
		() =>
			pack(
				{
					...snapshot,
					files: { ...files, "evidence/claude-paseo/preflight.json": baseline },
				},
				[],
			),
		/invalid Claude Paseo preflight evidence/,
	);
	const deployed = await render({
		candidateBinding: previewClaudePaseoBindingFromArchive(pack(snapshot, [])),
	});
	for (const role of ["api", "worker"]) {
		const adopted = await readClaudePaseoCandidateBindingV1(
			new URL(
				`file://${f.config(
					`rendered-${role}/${key}`,
					Buffer.from(
						deployed.values.values.configuration[role][key],
						"base64",
					).toString(),
				)}`,
			),
		);
		const binding = resolveClaudePaseoCandidateModelBindingV1(
			adopted,
			[
				{
					templateId: "claude",
					driver: "claude",
					imageDigest: digest,
					protocol: "anthropic-messages-v1",
				},
			],
			{ agentId: target.agentId, userId: "scope-user", revision: 3 },
		);
		assert.equal(binding.transport, "paseo-sdk-pod");
	}
	assert.equal(deployed.values.values.configuration.api[key], candidateBinding);
	assert.equal(
		deployed.values.values.configuration.worker[key],
		candidateBinding,
	);
	assert.equal(
		deployed.values.values.configuration.api["standard-template-target.json"],
		undefined,
	);
	unlinkSync(rawScopeFile);
	const archive = pack(
		{
			...snapshot,
			files: Object.fromEntries(
				Object.entries(files).filter(
					([path]) => !path.includes("claude-paseo"),
				),
			),
		},
		[],
	);
	const restoreArchive = () =>
		restoreClaudePaseoWithdrawalArchive(f.root, "p2", sha, archive);
	restoreArchive();
	const restored = await render({});
	rmSync(join(f.root, ".secrets/p2/release-config", sha), { recursive: true });
	restoreArchive();
	const recovered = await render({});
	assert.equal(recovered.manifest, restored.manifest);
	assert.equal(
		recovered.values.values.configuration.api[
			"template-validation-claude.json"
		],
		baseline,
	);
	assert.equal(
		recovered.values.values.configuration.worker[
			"execution-capacity-profiles.json"
		],
		baseline,
	);
	assert.equal(restored.values.values.configuration.api[key], undefined);
	assert.equal(restored.values.values.configuration.worker[key], undefined);
	assert.deepEqual(
		restored.values.values.chartSecrets,
		deployed.values.values.chartSecrets,
	);
});

test("render keeps the selected preview's images, validation and installation material together for every slot", async (t) => {
	for (const id of ["p1", "p2", "p3", "p4", "p5"]) {
		const f = fixture(t, id);
		const result = await renderPreviewValues(f.slot, f.release);
		assert.equal(result.prefix, f.target);
		assert.equal(result.values.images.web, f.target + "/web@" + digest);
		assert.equal(
			result.values.postgres.bootstrapInstallationId,
			installationId,
		);
		assert.equal(result.values.directory.corpId, "fixture-corporation");
		assert.equal(
			Buffer.from(
				result.values.chartSecrets.items["slot-marker"].data.value,
				"base64",
			).toString(),
			id,
		);
		assert.equal(result.values.imageCaches.groups.length, 4);
		assert.ok(
			result.values.standardTemplateRegistry.repositories.every((value) =>
				value.includes("/preview/" + id + "/"),
			),
		);
		assert.match(
			Buffer.from(
				result.values.configuration.worker["configuration.mjs"],
				"base64",
			).toString(),
			new RegExp(uid, "u"),
		);
	}
});

test("the full preview Helm chart uses the selected slot's domain, image registry, and values layers", async (t) => {
	const slots = ["p1", "p2", "p3", "p4", "p5"];
	const hostFor = (id) => `preview-${id}.fixture.invalid`;
	const registryFor = (id) => `registry-${id}.fixture.invalid`;
	const productionHost = "production.fixture.invalid";
	const ingressClassName = "new-magic-nginx";
	for (const id of slots) {
		await t.test(id, async (t) => {
			const host = hostFor(id);
			const registry = registryFor(id);
			const base = `${registry}/project-${id}/agent-infra`;
			const f = fixture(t, id, base);
			const tls = `preview-${id}-tls`;
			f.setLane({
				...f.lane,
				productionHosts: [productionHost],
				standardTemplateRegistry: {
					...f.lane.standardTemplateRegistry,
					endpoint: `https://${registry}`,
					imageReferencePrefix: registry,
					authentication: {
						realm: `https://${registry}/token`,
						service: `fixture-${id}`,
					},
					credentialsSecretRef: {
						name: `registry-reader-${id}`,
						key: "credentials.json",
					},
				},
			});
			const environment = f.config(`values-${id}.yaml`, {
				publicOrigin: "https://environment.fixture.invalid",
				chartSecrets: { enabled: true },
				configuration: { enabled: true },
				web: { preStopSleepSeconds: 3 },
			});
			const genericValues = {
				ingress: { enabled: true, className: ingressClassName },
				publicOrigin: "https://generic.fixture.invalid",
				workloadNamespace: f.namespace,
				web: { preStopSleepSeconds: 8 },
				images: { web: `ignored-generic.fixture.invalid/web@${digest}` },
				imageCaches: { enabled: true },
			};
			const generic = f.config(
				`values-generic-chart-${id}.yaml`,
				genericValues,
			);
			const certificateValues = {
				publicOrigin: `https://${host}`,
				ingress: { host, tlsSecret: tls },
				certificates: [
					{
						name: tls,
						secretName: tls,
						dnsNames: [host],
						clusterIssuer: "fixture-issuer",
					},
				],
			};
			const certificate = f.config(
				`environments/${id}/certificate.json`,
				certificateValues,
			);
			const helmCalls = [];
			const render = (release = f.release) =>
				renderPreviewChart({
					slot: f.slot,
					release,
					chart,
					work: f.root,
					ingressClassName,
					skillHubEnabled: false,
					options: { expectedUid: uid },
					helm: (args) => {
						helmCalls.push(args);
						return execFileSync("helm", args, {
							encoding: "utf8",
							stdio: ["ignore", "pipe", "pipe"],
						});
					},
					kube: () =>
						JSON.stringify({ serverVersion: { gitVersion: "v1.36.0" } }),
				});
			const result = await render();
			assert.deepEqual(
				helmCalls.map(([action]) => action),
				["lint", "template"],
			);
			const filesFor = (args) =>
				args.flatMap((arg, index) => (arg === "-f" ? [args[index + 1]] : []));
			const generated = filesFor(helmCalls[1])[2];
			assert.equal(
				generated,
				join(dirname(result.manifestPath), "values.json"),
			);
			for (const args of helmCalls) {
				assert.equal(args[args.indexOf("-n") + 1], f.namespace);
				assert.deepEqual(filesFor(args), [
					environment,
					generic,
					generated,
					certificate,
				]);
			}

			const resource = (kind, name) => {
				const found = result.documents.find(
					(item) => item.kind === kind && item.metadata.name === name,
				);
				assert.ok(found, `${kind} ${name}`);
				assert.equal(found.metadata.namespace, f.namespace);
				return found;
			};
			const ingress = resource("Ingress", "agent-infra-web").spec;
			assert.equal(ingress.ingressClassName, ingressClassName);
			assert.deepEqual(
				ingress.rules.map((rule) => rule.host),
				[host],
			);
			assert.deepEqual(ingress.tls, [{ hosts: [host], secretName: tls }]);
			assert.deepEqual(resource("Certificate", tls).spec.dnsNames, [host]);
			const reference = (name) => `${base}/preview/${id}/${name}@${digest}`;
			const web = resource(
				"Deployment",
				"agent-infra-web",
			).spec.template.spec.containers.find(({ name }) => name === "web");
			assert.equal(web.image, reference("web"));
			assert.equal(web.lifecycle.preStop.sleep.seconds, 8);
			for (const role of ["api", "worker"]) {
				const pod = resource("Deployment", `agent-infra-${role}`).spec.template
					.spec;
				const container = pod.containers.find(
					({ name }) => name === `platform-${role}`,
				);
				assert.equal(container.image, reference(`platform-${role}`));
				const env = Object.fromEntries(
					container.env.map(({ name, value }) => [name, value]),
				);
				const renderedRegistry = JSON.parse(
					env.AGENT_INFRA_STANDARD_TEMPLATE_REGISTRY,
				);
				assert.equal(renderedRegistry.imageReferencePrefix, registry);
				assert.deepEqual(
					renderedRegistry.repositories,
					templateIds.map(
						(name) =>
							`project-${id}/agent-infra/preview/${id}/agent-runtime-${name}`,
					),
				);
				if (role === "api")
					assert.equal(env.PLATFORM_PUBLIC_ORIGIN, `https://${host}`);
			}
			const workerPod = resource("Deployment", "agent-infra-worker").spec
				.template.spec;
			const workerConfig = workerPod.volumes.find(
				({ name }) => name === "worker-configuration",
			);
			const workerModule = Buffer.from(
				resource("Secret", workerConfig.secret.secretName).data[
					"configuration.mjs"
				],
				"base64",
			).toString();
			assert.ok(workerModule.includes(reference("platform-worker")));
			const marker = resource("Secret", "slot-marker");
			assert.equal(Buffer.from(marker.data.value, "base64").toString(), id);
			const caches = result.documents.filter(
				({ kind }) => kind === "ImageCache",
			);
			assert.deepEqual(
				caches.flatMap(({ spec }) => spec.images).sort(),
				[
					...templateIds.map((name) => reference(`agent-runtime-${name}`)),
					reference("agent-runtime-host"),
					reference("platform-api"),
					reference("platform-worker"),
				].sort(),
			);
			for (const cache of caches) {
				assert.equal(
					cache.metadata.labels["agent-infra.agora.io/cache-owner"],
					f.namespace,
				);
				assert.deepEqual(cache.spec.imagePullSecrets, [
					`${f.namespace}:registry-creds`,
				]);
			}
			for (const other of slots.filter((slot) => slot !== id)) {
				for (const value of [
					hostFor(other),
					registryFor(other),
					`agent-infra-preview-${other}`,
					`/preview/${other}/`,
				]) {
					assert.ok(
						!result.manifest.includes(value) && !workerModule.includes(value),
						`foreign slot ${other}: ${value}`,
					);
				}
			}

			if (id === "p5") {
				const calls = helmCalls.length;
				await assert.rejects(
					render({
						...f.release,
						source: { ...f.release.source, previewSlot: "p4" },
					}),
					/PREVIEW_RENDER_SOURCE_INVALID/u,
				);
				assert.equal(helmCalls.length, calls);
				f.config(`values-generic-chart-${id}.yaml`, {
					...genericValues,
					workloadNamespace: "agent-infra-preview-p4",
				});
				await assert.rejects(render(), /PREVIEW_CHART_MANIFEST_INVALID/u);
				assert.deepEqual(
					helmCalls.slice(calls).map(([action]) => action),
					["lint", "template"],
				);
			}
		});
	}
});

test("p1 Helm protects the approved PostgreSQL role initialization probe", async (t) => {
	const f = fixture(t, "p1");
	const ingressClassName = "new-magic-nginx";
	const host = "preview-p1.fixture.invalid";
	const tls = "preview-p1-tls";
	f.setLane({
		...f.lane,
		productionHosts: ["production.fixture.invalid"],
		standardTemplateRegistry: {
			...f.lane.standardTemplateRegistry,
			endpoint: "https://registry.example",
			imageReferencePrefix: "registry.example",
			authentication: {
				realm: "https://registry.example/token",
				service: "fixture",
			},
			credentialsSecretRef: {
				name: "registry-reader",
				key: "credentials.json",
			},
		},
	});
	f.config("values-p1.yaml", { chartSecrets: { enabled: true } });
	const generic = { ingress: { enabled: true, className: ingressClassName } };
	f.config("values-generic-chart-p1.yaml", {
		...generic,
		postgres: { enabled: true },
	});
	const certificate = {
		publicOrigin: `https://${host}`,
		ingress: { host, tlsSecret: tls },
		certificates: [
			{
				name: tls,
				secretName: tls,
				dnsNames: [host],
				clusterIssuer: "fixture-issuer",
			},
		],
	};
	const certificatePath = "environments/p1/certificate.json";
	f.config(certificatePath, certificate);
	let helmCalls = 0;
	const render = (postgresInitializationSecret, provenance) =>
		renderPreviewChart({
			slot: f.slot,
			release: f.release,
			chart,
			work: f.root,
			ingressClassName,
			skillHubEnabled: false,
			postgresInitializationSecret,
			provenance,
			options: { expectedUid: uid },
			helm: (args) => {
				helmCalls += 1;
				return execFileSync("helm", args, {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
			kube: () => JSON.stringify({ serverVersion: { gitVersion: "v1.36.0" } }),
		});
	const postgresSpec = ({ documents }) =>
		documents.find(
			({ kind, metadata }) =>
				kind === "StatefulSet" && metadata.name === "agent-infra-postgres",
		).spec;
	const probe = (result) =>
		postgresSpec(result).template.spec.containers[0].startupProbe.exec.command;
	assert.equal(probe(await render())[0], "pg_isready");
	const { postgresInitializationSecret, values } = roleInitializationFixture(f);
	f.config("values-generic-chart-p1.yaml", { ...generic, ...values });
	const provenance = { previewSlot: {} };
	const approved = await render(postgresInitializationSecret, provenance);
	assert.match(
		probe(approved).at(-1),
		/SELECT installation_id FROM agent_infra_preview_bootstrap.roles/u,
	);
	assert.ok(
		probe(approved).at(-1).includes(`test "$installed" = "${installationId}"`),
	);

	const same = {
		requireRoleInitialization: true,
		bootstrapInstallationId: installationId,
	};
	f.config(certificatePath, { ...certificate, postgres: same });
	const sameValues = await render(postgresInitializationSecret, {
		...provenance,
		postgres: same,
	});
	assert.equal(sameValues.manifest, approved.manifest);
	f.config(certificatePath, {
		...certificate,
		postgres: { storageSize: "30Gi" },
	});
	const differentStorage = await render(
		postgresInitializationSecret,
		provenance,
	);
	assert.deepEqual(probe(differentStorage), probe(approved));
	assert.equal(
		postgresSpec(differentStorage).volumeClaimTemplates[0].spec.resources
			.requests.storage,
		"30Gi",
	);

	for (const [label, postgres] of [
		["role requirement", { requireRoleInitialization: false }],
		["installation ID", { bootstrapInstallationId: uid }],
		["whole values map", null],
	]) {
		await t.test("certificate cannot override " + label, async () => {
			f.config(certificatePath, { ...certificate, postgres });
			const calls = helmCalls;
			await assert.rejects(render(postgresInitializationSecret, provenance), {
				message: "PREVIEW_POSTGRES_INITIALIZATION_INVALID",
			});
			assert.equal(helmCalls, calls);
		});
	}
	f.config(certificatePath, certificate);
	await t.test("provenance cannot override the bootstrap ID", async () => {
		const calls = helmCalls;
		await assert.rejects(
			render(postgresInitializationSecret, {
				...provenance,
				postgres: { bootstrapInstallationId: uid },
			}),
			{
				message: "PREVIEW_POSTGRES_INITIALIZATION_INVALID",
			},
		);
		assert.equal(helmCalls, calls);
	});
});

test("preview ECI uses the selected Codex SDK repository and fixes the Native executor to its published source", async (t) => {
	const spawnSync = childProcess.spawnSync;
	let runnerJob;
	const commands = t.mock.method(
		childProcess,
		"spawnSync",
		(file, args, options) => {
			if (file === "helm" && args.includes("list"))
				return { status: 0, stdout: Buffer.from("[]") };
			if (
				file === process.execPath &&
				args[0].endsWith("/template-model-preflight.mjs")
			) {
				runnerJob = JSON.parse(readFileSync(args[1], "utf8"));
				return { status: 1, stderr: Buffer.alloc(0) };
			}
			assert.equal(file, "git");
			return spawnSync(file, args, options);
		},
	);
	syncBuiltinESMExports();
	t.after(() => {
		commands.mock.restore();
		syncBuiltinESMExports();
	});
	const executorRepository =
		"ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex";
	const checkout = fileURLToPath(new URL("../", import.meta.url));
	for (const sdk of [true, false]) {
		await t.test(sdk ? "Codex SDK" : "Codex Native executor", async (t) => {
			const f = fixture(t, "p3");
			f.config("kubeconfig", "synthetic kubeconfig");
			f.material("material/relay-key", "synthetic-relay-key");
			f.material("config/worker/session-capacity.json", {
				resourceProfileRef: "fixture",
				resources: {
					requests: { cpu: "100m", memory: "128Mi" },
					limits: { cpu: "1", memory: "2Gi" },
				},
				storageSize: "20Gi",
				storageClassName: "fixture-disk",
				modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
				dnsEgress: [
					{ namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
				],
				codexSessionExecutor: {
					resources: {
						requests: { cpu: "250m", memory: "256Mi" },
						limits: { cpu: "1", memory: "512Mi" },
					},
					placement: { architecture: "amd64" },
				},
			});
			const templateSettings = {
				configurationRevision: "fixture-rev",
				modelId: "fixture-model",
				modelOptionId: "fixture:option",
				reasoningLevel: "high",
				runtimeConfigVersion: "v1",
			};
			f.config("environments/p3/template-preflight.json", {
				schemaVersion: 1,
				templates: Object.fromEntries(
					templateIds.map((id) => [id, templateSettings]),
				),
				approvedRelayOrigin: "https://relay.fixture.invalid",
				placement: {
					nodeSelector: {
						type: "virtual-kubelet",
						"kubernetes.io/arch": "amd64",
					},
					tolerations: [
						{
							key: "virtual-kubelet.io/provider",
							operator: "Equal",
							value: "alibabacloud",
							effect: "NoSchedule",
						},
					],
				},
			});
			const bindings = templateIds.map((id) => ({
				templateId: id,
				imageDigest: digest,
				imageRepository: `${f.target}/agent-runtime-${id}`,
				...(sdk && id === "codex" ? { transport: "paseo-sdk-pod" } : {}),
			}));
			const config = {
				api: {
					"configuration.mjs":
						Buffer.from(`export const apiInput = ${JSON.stringify({
							templates: bindings.map((binding) => ({
								...binding,
								configurationRevision: templateSettings.configurationRevision,
								modelBinding: binding,
							})),
						})};
`).toString("base64"),
				},
				worker: {
					"configuration.mjs":
						Buffer.from(`const templateModelBindings=${JSON.stringify(bindings)};
`).toString("base64"),
				},
			};
			const manifest = JSON.stringify({
				apiVersion: "apps/v1",
				kind: "Deployment",
				metadata: { name: "agent-infra-worker", namespace: f.namespace },
				spec: {
					template: { spec: { containers: [{ name: "platform-worker" }] } },
				},
			});
			const selectedRepository = bindings[0].imageRepository;
			const expectedRepository = sdk ? selectedRepository : executorRepository;
			const purpose = (name) => name + "@" + digest;
			const run = (codexRepository) => {
				const groups = Object.fromEntries(
					bindings.map((row) => [
						`imc-${row.templateId}`,
						[
							purpose(
								row.templateId === "codex"
									? codexRepository
									: row.imageRepository,
							),
						],
					]),
				);
				const policy = {
					kind: "ValidatingAdmissionPolicy",
					metadata: {
						name: f.namespace + "-session-image-cache",
						labels: { "app.kubernetes.io/name": "agent-infra" },
					},
					spec: {
						matchConstraints: {
							namespaceSelector: {
								matchLabels: { "kubernetes.io/metadata.name": f.namespace },
							},
						},
						variables: [{ name: "caches", expression: JSON.stringify(groups) }],
					},
				};
				const kube = (args) => {
					if (args.includes("kube-system")) return uid;
					if (args.includes("namespace"))
						return JSON.stringify({
							metadata: {
								name: f.namespace,
								uid,
								labels: {
									"agent-infra.agora.io/environment": "p3",
									"agent-infra.agora.io/bootstrap-id": installationId,
								},
							},
						});
					if (args.includes("validatingadmissionpolicy")) return "";
					assert.ok(args.includes("imagecaches.eci.alibabacloud.com"));
					return JSON.stringify({
						items: Object.entries(groups).map(([id, images]) => ({
							metadata: {
								labels: {
									"agent-infra.agora.io/cache-owner":
										"agent-infra-release-cache-v1",
								},
							},
							spec: { images },
							status: { imageCacheId: id, phase: "Ready" },
						})),
					});
				};
				return measurePreviewTemplatePreflight({
					slot: f.slot,
					release: f.release,
					work: f.root,
					chart: {
						manifest,
						documents: [policy],
						values: { values: { configuration: config } },
					},
					env: {
						GITHUB_WORKSPACE: checkout,
						AGENT_INFRA_SOURCE_WORKTREE: checkout,
						ACK_IMAGE_CACHE_REQUIRED: "true",
					},
					kube,
				});
			};
			runnerJob = undefined;
			await assert.rejects(run(expectedRepository), {
				message: "PREVIEW_PREFLIGHT_MEASUREMENT_FAILED",
			});
			assert.equal(runnerJob?.imageReference, purpose(expectedRepository));
			assert.equal(
				runnerJob?.imagePullSecret,
				sdk ? f.lane.images.pullSecret : undefined,
			);
			assert.equal(runnerJob?.transport, sdk ? "paseo-sdk-pod" : undefined);

			runnerJob = undefined;
			await assert.rejects(run(sdk ? executorRepository : selectedRepository), {
				message: "PREVIEW_PREFLIGHT_CACHE_NOT_READY",
			});
			assert.equal(runnerJob, undefined);
		});
	}
});

test("render refuses other slots' release, UID material, Registry path and manifest file", async (t) => {
	const f = fixture(t, "p2");
	await assert.rejects(
		renderPreviewValues(f.slot, {
			...f.release,
			source: { ...f.release.source, previewSlot: "p3" },
		}),
		/PREVIEW_RENDER_SOURCE_INVALID/,
	);
	f.setLane({
		...f.lane,
		images: {
			...f.lane.images,
			releasePullPrefix: f.lane.images.pullPrefix + "/preview/p3",
		},
	});
	await assert.rejects(
		renderPreviewValues(f.slot, f.release),
		/PREVIEW_RENDER_REGISTRY_INVALID/,
	);
	f.setLane(f.lane);
	f.material("material/installation.json", {
		...f.installation,
		namespace: "agent-infra",
	});
	await assert.rejects(
		renderPreviewValues(f.slot, f.release),
		/PREVIEW_RENDER_INSTALLATION_INVALID/,
	);
	f.material("material/installation.json", f.installation);
	f.material("secrets.json", {
		items: { value: { keys: { value: "material/foreign" } } },
	});
	const foreign = f.config(".secrets/p3/material/marker", "do not import");
	symlinkSync(foreign, join(f.root, ".secrets/p2/material/foreign"));
	await assert.rejects(
		renderPreviewValues(f.slot, f.release),
		/PREVIEW_RENDER_PATH_INVALID/,
	);
});

test("p1 renders the production Worker placement and gateway capabilities", async (t) => {
	const f = fixture(t, "p1");
	const host = "preview.fixture.invalid";
	const workerSettings = {
		agentWorkloadScheduling: { enabled: true, compute: "acs" },
		sessionRuntimeScheduling: { enabled: true, compute: "acs" },
		worker: { nativeMetadataGateway: { enabled: true } },
	};
	f.config("values-p1.yaml", {
		configuration: { enabled: true },
		postgres: {
			enabled: true,
			storageClass: "fixture-p1-storage",
			storageSize: "8Gi",
		},
		platformApi: {
			oidcClientSecretRef: { name: "fixture-p1-oidc", key: "client-secret" },
		},
	});
	f.config("values-generic-chart-p1.yaml", workerSettings);
	f.config("environments/p1/certificate.json", {
		publicOrigin: `https://${host}`,
		ingress: {
			enabled: true,
			className: "nginx",
			host,
			tlsSecret: "preview-tls",
		},
		certificates: [
			{
				name: "preview-tls",
				secretName: "preview-tls",
				dnsNames: [host],
				clusterIssuer: "fixture",
			},
		],
	});
	// The preview image context consumes the repository list, so keep its complete
	// registry shape distinct from the production chart values.
	f.setLane({
		...f.lane,
		productionHosts: ["production.fixture.invalid"],
		standardTemplateRegistry: {
			...f.lane.standardTemplateRegistry,
			endpoint: "https://registry.example",
			imageReferencePrefix: "registry.example",
			authentication: {
				realm: "https://registry.example/token",
				service: "fixture",
			},
			credentialsSecretRef: {
				name: "registry-reader",
				key: "credentials.json",
			},
		},
	});
	const helm = (args, values) =>
		execFileSync("helm", args, {
			input: values && JSON.stringify(values),
			encoding: "utf8",
			stdio: ["pipe", "pipe", "pipe"],
		});
	const preview = await renderPreviewChart({
		slot: f.slot,
		release: f.release,
		chart,
		work: f.root,
		ingressClassName: "nginx",
		skillHubEnabled: false,
		helm,
		kube: () => JSON.stringify({ serverVersion: { gitVersion: "v1.36.0" } }),
	});
	const companion = "template-publication.mjs";
	const selected = productionPublicationWorkerValues(
		readFileSync(join(chart, "files", companion)),
	);
	const config = Buffer.from("export const fixture = 1;\n").toString("base64");
	const productionValues = {
		...workerSettings,
		workloadNamespace: "production-fixture",
		postgres: {
			enabled: true,
			storageClass: "fixture-prod-storage",
			storageSize: "20Gi",
		},
		platformApi: {
			oidcClientSecretRef: { name: "fixture-prod-oidc", key: "client-secret" },
		},
		automaticTemplatePublication: {
			enabled: true,
			origin: "https://production.fixture.invalid",
			publicationIds: { pi: "fixture-pi" },
			secretRef: { name: "fixture-authority", key: "publications.json" },
		},
		configuration: {
			enabled: true,
			api: {
				"configuration.mjs": config,
				"template-validation-pi.json": Buffer.from(
					JSON.stringify({
						schemaVersion: 2,
						candidate: {
							templateId: "pi",
							imageDigest: digest,
							configurationRevision: "fixture",
						},
						adoption: { target: { installationId } },
					}),
				).toString("base64"),
			},
			worker: { "configuration.mjs": config, ...selected.configuration.worker },
		},
	};
	const renderProduction = () =>
		helm(
			[
				"template",
				"agent-infra",
				chart,
				"-n",
				"production-fixture",
				"--kube-version",
				"v1.36.0",
				"-f",
				"-",
			],
			productionValues,
		);
	const production = parseAllDocuments(renderProduction())
		.map((doc) => doc.toJSON())
		.filter(Boolean);
	const workerEnv = (documents) => {
		const worker = documents.find(
			(doc) =>
				doc.kind === "Deployment" && doc.metadata.name === "agent-infra-worker",
		);
		const container = worker.spec.template.spec.containers.find(
			(item) => item.name === "platform-worker",
		);
		const env = Object.fromEntries(
			container.env.map(({ name, value }) => [name, value]),
		);
		return {
			agent: JSON.parse(env.AGENT_INFRA_AGENT_WORKLOAD_PLACEMENT),
			session: JSON.parse(env.AGENT_INFRA_SESSION_RUNTIME_PLACEMENT),
			piSession: JSON.parse(env.AGENT_INFRA_PI_SESSION_ECI_PLACEMENT),
			certificateReconciliationWrites:
				env.PLATFORM_WORKER_CERTIFICATE_RECONCILIATION_WRITES,
			nativeMetadataGateway:
				env.PLATFORM_WORKER_NATIVE_METADATA_GATEWAY_ENABLED,
		};
	};
	assert.deepEqual(workerEnv(preview.documents), {
		agent: {
			architecture: "amd64",
			compute: "acs",
			legacyUnplaced: "retain-until-lifecycle",
		},
		session: { architecture: "amd64", compute: "acs" },
		piSession: { architecture: "amd64", legacyUnplaced: "reject" },
		certificateReconciliationWrites: "false",
		nativeMetadataGateway: "true",
	});
	assert.deepEqual(workerEnv(preview.documents), workerEnv(production));
	const find = (documents, kind, name) =>
		documents.find((doc) => doc.kind === kind && doc.metadata.name === name);
	const storage = (documents) =>
		find(documents, "StatefulSet", "agent-infra-postgres").spec
			.volumeClaimTemplates[0].spec;
	assert.equal(
		storage(preview.documents).storageClassName,
		"fixture-p1-storage",
	);
	assert.equal(storage(preview.documents).resources.requests.storage, "8Gi");
	assert.equal(storage(production).storageClassName, "fixture-prod-storage");
	const identity = (documents) => {
		const api = find(documents, "Deployment", "agent-infra-api");
		return api.spec.template.spec.volumes.find((volume) =>
			volume.secret?.secretName?.endsWith("-oidc"),
		).secret;
	};
	assert.equal(identity(preview.documents).secretName, "fixture-p1-oidc");
	assert.equal(identity(production).secretName, "fixture-prod-oidc");
	const gateway = "agent-infra-platform-worker-native-metadata";
	const policy = find(preview.documents, "NetworkPolicy", gateway);
	const service = find(preview.documents, "Service", gateway);
	const releaseNamespace = preview.args[preview.args.indexOf("-n") + 1];
	assert.equal(releaseNamespace, f.namespace);
	assert.equal(policy.metadata.namespace ?? releaseNamespace, f.namespace);
	assert.equal(service.metadata.namespace ?? releaseNamespace, f.namespace);
	assert.deepEqual(policy.spec.podSelector.matchLabels, service.spec.selector);
	assert.deepEqual(
		policy.spec.ingress,
		find(production, "NetworkPolicy", gateway).spec.ingress,
	);
	assert.equal(
		find(production, "NetworkPolicy", gateway).metadata.namespace,
		"production-fixture",
	);
	assert.ok(
		preview.documents.every(
			(doc) =>
				!doc.metadata.namespace || doc.metadata.namespace === f.namespace,
		),
	);
	assert.match(preview.manifest, /preview\.fixture\.invalid/u);
	assert.doesNotMatch(
		preview.manifest,
		/production\.fixture\.invalid|fixture-prod-oidc|fixture-prod-storage/u,
	);
	delete productionValues.configuration.worker[companion];
	assert.throws(renderProduction, (error) =>
		/automaticTemplatePublication requires the selected App Worker companion/u.test(
			error.stderr,
		),
	);
});

test("preview keeps the Worker network bytes when the capacity import ends in CRLF", async (t) => {
	const f = fixture(t, "p1");
	const source =
		"import sessionCapacity from './session-capacity.json' with { type: 'json' };\r\nexport { sessionCapacity };\r\n";
	f.material("config/worker/worker-network.mjs", source);
	const rendered = await renderPreviewValues(f.slot, f.release);
	assert.equal(
		rendered.values.configuration.worker["worker-network.mjs"],
		Buffer.from(source).toString("base64"),
	);
});

test("render keeps an unscoped p1 installation on the original shared pull prefix", async (t) => {
	const f = fixture(t, "p1");
	delete f.release.source.previewSlot;
	const result = await renderPreviewValues(f.slot, f.release, {
		expectedUid: uid,
	});
	assert.equal(result.prefix, f.lane.images.pullPrefix);
	assert.ok(
		result.releaseReferences.every((ref) => !ref.includes("/preview/p1/")),
	);
	await assert.rejects(
		renderPreviewValues(f.slot, f.release, {
			expectedUid: installationId,
		}),
		/PREVIEW_RENDER_INSTALLATION_INVALID/,
	);
});

test("the cache group limit follows the lane's retained template releases", async (t) => {
	const f = fixture(t, "p1");
	delete f.release.source.previewSlot;
	const worker = join(f.root, ".secrets/p1/config/worker/configuration.mjs");
	writeFileSync(
		worker,
		readFileSync(worker, "utf8").replace(
			/^const templateModelBindings=(\[.*\]);$/mu,
			(_, bindings) =>
				"const templateModelBindings=" +
				JSON.stringify([
					...JSON.parse(bindings),
					...templateIds.map((templateId) => ({
						templateId,
						imageRepository:
							f.lane.images.pullPrefix + "/agent-runtime-" + templateId,
						imageDigest: "sha256:" + "c".repeat(64),
					})),
				]) +
				";",
		),
	);
	await assert.rejects(renderPreviewValues(f.slot, f.release), {
		message: "PREVIEW_RENDER_CACHE_LIMIT: 8 groups exceed the limit 4",
	});
	f.setLane({
		...f.lane,
		images: {
			...f.lane.images,
			retainedTemplateReleases: [
				"releases/templates/" + "c".repeat(40) + ".json",
			],
		},
	});
	const result = await renderPreviewValues(f.slot, f.release);
	assert.equal(result.values.imageCaches.groups.length, 8);
});

test("ordinary Web rendering does not require a private Skill delivery image literal", async (t) => {
	const f = fixture(t, "p2");
	const worker = join(f.root, ".secrets/p2/config/worker/configuration.mjs");
	writeFileSync(
		worker,
		readFileSync(worker, "utf8").replace(/^const worker = .*;\n/mu, ""),
	);
	const result = await renderPreviewValues(f.slot, f.release);
	assert.equal(
		result.values.images.worker,
		f.target + "/platform-worker@" + digest,
	);
});

test("the p2 Helm render uses its protected overlays and blocks production and cross-slot objects", async (t) => {
	const f = fixture(t, "p2");
	const host = "preview-p2.example.test";
	const tlsSecret = "preview-p2-tls";
	const ingressClassName = "p2-approved-nginx";
	const ingress = {
		apiVersion: "networking.k8s.io/v1",
		kind: "Ingress",
		metadata: { name: "agent-infra-web", namespace: f.namespace },
		spec: {
			ingressClassName,
			rules: [{ host }],
			tls: [{ secretName: tlsSecret, hosts: [host] }],
		},
	};
	f.setLane({
		...f.lane,
		productionHosts: ["prod.example.test"],
		standardTemplateRegistry: {
			...f.lane.standardTemplateRegistry,
			endpoint: "https://registry.example",
			imageReferencePrefix: "registry.example",
			authentication: {
				realm: "https://registry.example/token",
				service: "fixture",
			},
			credentialsSecretRef: {
				name: "registry-reader",
				key: "credentials.json",
			},
		},
	});
	const values = f.config(
		"values-p2.yaml",
		"publicOrigin: https://" + host + "\n",
	);
	const generic = f.config(
		"values-generic-chart-p2.yaml",
		"ingress: {enabled: true, className: " + ingressClassName + "}\n",
	);
	const overlay = f.config("environments/p2/certificate.json", {
		publicOrigin: "https://" + host,
		ingress: { host, tlsSecret },
		certificates: [
			{
				name: tlsSecret,
				dnsNames: [host],
				secretName: tlsSecret,
				clusterIssuer: "fixture-issuer",
			},
		],
	});
	const helmCalls = [];
	let mutateRendered = () => {};
	let postgresInitializationSecret;
	const render = () =>
		renderPreviewChart({
			slot: f.slot,
			release: f.release,
			chart,
			work: f.root,
			ingressClassName,
			skillHubEnabled: false,
			postgresInitializationSecret,
			options: { expectedUid: uid, pending: true },
			helm: (args) => {
				helmCalls.push(args);
				if (args[0] !== "template") return "";
				if (!postgresInitializationSecret) return JSON.stringify(ingress);
				const actual = execFileSync(
					"helm",
					[
						...args,
						...["postgres", "chart-secrets", "migrations", "directory"].flatMap(
							(name) => ["--show-only", "templates/" + name + ".yaml"],
						),
					],
					{ encoding: "utf8" },
				);
				const objects = parseAllDocuments(actual).map((document) =>
					document.toJSON(),
				);
				mutateRendered(objects);
				return [ingress, ...objects]
					.map((object) => JSON.stringify(object))
					.join("\n---\n");
			},
			kube: () => JSON.stringify({ serverVersion: { gitVersion: "v1.36.0" } }),
		});
	const result = await render();
	assert.equal(result.values.prefix, f.target);
	assert.deepEqual(
		helmCalls.map(([action]) => action),
		["lint", "template"],
	);
	assert.ok(
		helmCalls.every((args) =>
			[values, generic, overlay, f.namespace, "v1.36.0"].every((path) =>
				args.includes(path),
			),
		),
	);
	assert.ok(
		helmCalls.every((args) =>
			args.includes('automaticTemplatePublication={"enabled":false}'),
		),
	);
	// The certificate overlay outranks the generated values and cannot replace the checked cache groups.
	const certificate = readFileSync(overlay, "utf8");
	writeFileSync(
		overlay,
		JSON.stringify({
			...JSON.parse(certificate),
			imageCaches: {
				groups: [1, 2, 3, 4, 5].map((index) => [
					"registry.example/extra@sha256:" + String(index).repeat(64),
					f.target + "/platform-worker@" + digest,
				]),
			},
		}),
	);
	const calls = helmCalls.length;
	await assert.rejects(render(), /PREVIEW_CHART_INPUT_INVALID/);
	assert.equal(helmCalls.length, calls);
	writeFileSync(overlay, certificate);
	ingress.spec.ingressClassName = "wrong-nginx";
	await assert.rejects(render(), /PREVIEW_CHART_HOST_INVALID/);
	ingress.spec.ingressClassName = ingressClassName;
	ingress.metadata.namespace = "agent-infra-preview-p3";
	await assert.rejects(render(), /PREVIEW_CHART_MANIFEST_INVALID/);
	ingress.metadata.namespace = f.namespace;
	ingress.spec.rules[0].host = "prod.example.test";
	await assert.rejects(render(), /PREVIEW_CHART_HOST_INVALID/);
	ingress.spec.rules[0].host = host;

	const {
		postgresInitializationSecret: approvedSecret,
		initFile,
		values: postgresValues,
		pg,
		adminSecret,
		database,
		directoryDatabase,
		directoryMigrationDatabase,
		platformUrl,
		directoryUrl,
		directoryMigrationUrl,
	} = roleInitializationFixture(f);
	postgresInitializationSecret = approvedSecret;
	f.config("values-generic-chart-p2.yaml", {
		ingress: { enabled: true, className: ingressClassName },
		...postgresValues,
	});

	await assert.doesNotReject(render);
	for (const [index, [kind, name, key, value]] of [
		["Secret", adminSecret, "password", "fixture-admin-password\n"],
		["Secret", adminSecret, "password", "\ufefffixture-admin-password"],
		["Secret", directoryMigrationDatabase, "url", " " + directoryMigrationUrl],
		[
			"Secret",
			directoryMigrationDatabase,
			"url",
			directoryMigrationUrl.replace(/\/directory$/u, "/%64irectory"),
		],
		[
			"Secret",
			database,
			"url",
			platformUrl.replace(/\/platform$/u, "/%70latform"),
		],
		[
			"Secret",
			directoryDatabase,
			"url",
			directoryUrl.replace(/\/directory$/u, "/%64irectory"),
		],
		[
			"Secret",
			database,
			"url",
			platformUrl.replace("platform:", "wrong_role:"),
		],
		[
			"Secret",
			directoryMigrationDatabase,
			"url",
			directoryMigrationUrl.replace(/\/directory$/u, "/wrong_db"),
		],
		[
			"Secret",
			directoryDatabase,
			"url",
			directoryUrl.replace(
				"fixture-runtime-password",
				"fixture-wrong-password",
			),
		],
		[
			"Secret",
			directoryDatabase,
			"url",
			directoryUrl.replace(f.namespace, "agent-infra-preview-p3"),
		],
		["Secret", database, "url", platformUrl.replace(pg, pg + ":5433")],
		[
			"Secret",
			database,
			"url",
			platformUrl.replace(pg, pg + ",agent-infra-preview-p3"),
		],
		[
			"Job",
			"agent-infra-directory-migration",
			"DIRECTORY_RUNTIME_DATABASE_ROLE",
			"wrong_runtime_role",
		],
		["StatefulSet", pg, "POSTGRES_USER", "wrong_admin_role"],
		[
			"Secret",
			postgresInitializationSecret,
			initFile,
			"fixture-chart-overlay-replacement",
		],
	].entries()) {
		mutateRendered = (objects) => {
			const object = objects.find(
				(item) => item.kind === kind && item.metadata.name === name,
			);
			if (kind === "Secret")
				object.data[key] = Buffer.from(value).toString("base64");
			else
				object.spec.template.spec.containers[0].env.find(
					(item) => item.name === key,
				).value = value;
		};
		await assert.rejects(
			render,
			{
				message: "PREVIEW_POSTGRES_INITIALIZATION_INVALID",
			},
			"invalid rendered database case " + index,
		);
	}
	mutateRendered = (objects) => {
		const postgres = objects.find(
			(item) => item.kind === "StatefulSet" && item.metadata.name === pg,
		);
		postgres.spec.template.spec.volumes
			.find((item) => item.name === "initialization")
			.secret.items.push({ key: "02-extra.sh", path: "02-extra.sh" });
	};
	await assert.rejects(render, /PREVIEW_POSTGRES_INITIALIZATION_INVALID/);
});

test("preview Helm retains Operations consumption while leaving approved cluster reads to the installer", async (t) => {
	const f = fixture(t, "p2");
	const host = "preview-p2.example.test";
	const ingressClassName = "p2-approved-nginx";
	f.setLane({
		...f.lane,
		productionHosts: ["prod.example.test"],
		standardTemplateRegistry: {
			...f.lane.standardTemplateRegistry,
			endpoint: "https://registry.example",
			imageReferencePrefix: "registry.example",
			authentication: {
				realm: "https://registry.example/token",
				service: "fixture",
			},
			credentialsSecretRef: {
				name: "registry-reader",
				key: "credentials.json",
			},
		},
	});
	const protectedValues = {
		ingress: { enabled: true, className: ingressClassName },
		configuration: { enabled: true },
		operations: {
			enabled: true,
			clusterReads: true,
			namespacePrefixedRoleName: true,
		},
	};
	f.config("values-p2.yaml", protectedValues);
	f.config("values-generic-chart-p2.yaml", {});
	const overlay = {
		publicOrigin: "https://" + host,
		ingress: { host, tlsSecret: "preview-tls" },
		certificates: [
			{
				name: "preview-tls",
				dnsNames: [host],
				secretName: "preview-tls",
				clusterIssuer: "test-issuer",
			},
		],
	};
	const overlayPath = "environments/p2/certificate.json";
	f.config(overlayPath, overlay);
	f.material("config/operations/configuration.json", {
		schemaVersion: 2,
		enabled: true,
		readCluster: true,
		scope: { namespace: f.namespace, clusterId: "test-cluster" },
	});
	let mutateOperationsPod;
	const render = () =>
		renderPreviewChart({
			slot: f.slot,
			release: f.release,
			chart,
			work: f.root,
			ingressClassName,
			skillHubEnabled: false,
			options: { expectedUid: uid },
			helm: (args) => {
				const output = execFileSync("helm", args, {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
				});
				if (!mutateOperationsPod || args[0] !== "template") return output;
				return parseAllDocuments(output)
					.map((document) => {
						const object = document.toJSON();
						if (
							object?.kind === "Deployment" &&
							object.metadata.name === "agent-infra-worker"
						) {
							mutateOperationsPod(object.spec.template.spec);
						}
						return JSON.stringify(object);
					})
					.join("\n---\n");
			},
			kube: () => JSON.stringify({ serverVersion: { gitVersion: "v1.36.0" } }),
		});
	const result = await render();
	assert.deepEqual(
		result.documents
			.filter((item) => item.metadata.name === "agent-infra-operations")
			.map((item) => item.kind)
			.sort(),
		["Role", "RoleBinding"],
	);
	assert.ok(
		!result.documents.some(
			(item) => item.metadata.name === f.namespace + "-operations",
		),
	);
	const worker = result.documents.find(
		(item) =>
			item.kind === "Deployment" && item.metadata.name === "agent-infra-worker",
	).spec.template.spec;
	const main = worker.containers.find(
		(container) => container.name === "platform-worker",
	);
	assert.equal(
		main.env.find(({ name }) => name === "AGENT_INFRA_OPERATIONS_CONFIG_FILE")
			.value,
		"/var/run/agent-infra/operations/configuration.json",
	);
	assert.equal(
		worker.volumes.find(({ name }) => name === "operations-configuration")
			.secret.secretName,
		result.values.values.operations.configurationSecret,
	);
	for (const [setting, identity, mountedSecret] of [
		["prometheusCredentialsSecret", "fixture-ops-basic", "fixture-ops-basic"],
		[
			"prometheusTLSSecretPrefix",
			"fixture-ops-mtls",
			"fixture-ops-mtls-worker",
		],
	]) {
		await t.test(
			"retains the Operations projection with " + setting,
			async () => {
				f.config("values-p2.yaml", {
					...protectedValues,
					operations: { ...protectedValues.operations, [setting]: identity },
				});
				const rendered = await render();
				const worker = rendered.documents.find(
					(object) =>
						object.kind === "Deployment" &&
						object.metadata.name === "agent-infra-worker",
				);
				const volume = worker.spec.template.spec.volumes.find(
					(item) => item.name === "operations-configuration",
				);
				const [config, auth] = volume.projected.sources;
				assert.equal(
					config.secret.name,
					rendered.values.values.operations.configurationSecret,
				);
				assert.equal(auth.secret.name, mountedSecret);
				mutateOperationsPod = (pod) => {
					const volume = pod.volumes.find(
						(item) => item.name === "operations-configuration",
					);
					volume.projected.sources[1].secret.items[0].path =
						"./configuration.json";
				};
				try {
					await assert.rejects(
						render,
						/PREVIEW_OPERATIONS_CONFIGURATION_INVALID/,
					);
				} finally {
					mutateOperationsPod = undefined;
				}
			},
		);
	}
	f.config("values-p2.yaml", protectedValues);
	f.config(overlayPath, {
		...overlay,
		configuration: {
			operations: {
				"configuration.json":
					Buffer.from('{"enabled":false}').toString("base64"),
			},
		},
	});
	await assert.rejects(render, /PREVIEW_OPERATIONS_CONFIGURATION_INVALID/);
	f.config(overlayPath, {
		...overlay,
		operations: { configurationSecret: "foreign-ops" },
	});
	await assert.rejects(render, /PREVIEW_OPERATIONS_CONFIGURATION_INVALID/);
	f.config(overlayPath, overlay);
	protectedValues.operations.enabled = false;
	f.config("values-p2.yaml", protectedValues);
	await assert.rejects(render, (error) =>
		/operations[\s\S]*enabled/.test(error.stdout ?? ""),
	);
});

test("Worker readback compares the deployed class with the protected projection", async (t) => {
	const f = fixture(t, "p2");
	const ingressClassName = "approved-p2-nginx";
	const capacity = {
		schemaVersion: 1,
		resourceProfileRef: "fixture",
		resources: {
			requests: { cpu: "500m", memory: "1Gi" },
			limits: { cpu: "1", memory: "2Gi" },
		},
		storageSize: "2Gi",
		storageClassName: "fixture-storage",
	};
	const profiles = [
		{
			imageDigest: digest,
			resourceProfileRef: "fixture",
			resourceConfigurationHash: workloadResourceConfigurationHashV1(capacity),
		},
	];
	f.material("config/worker/session-capacity.json", capacity);
	f.material("config/worker/execution-capacity-profiles.json", { profiles });
	const spec = {
		containers: [
			{
				name: "platform-worker",
				image: f.target + "/platform-worker@" + digest,
			},
		],
	};
	const manifest = JSON.stringify({
		kind: "Deployment",
		metadata: { name: "agent-infra-worker", namespace: f.namespace },
		spec: { template: { spec } },
	});
	let liveClass = ingressClassName;
	const kube = (args) => {
		if (args[1] === "namespace") return uid;
		if (args[1] === "pods")
			return JSON.stringify({
				items: [
					{
						metadata: { name: "one", namespace: f.namespace },
						spec,
						status: { conditions: [{ type: "Ready", status: "True" }] },
					},
				],
			});
		assert.equal(args[0], "exec");
		return JSON.stringify({
			...capacity,
			namespace: f.namespace,
			ingressClassName: liveClass,
			profiles,
		});
	};
	const verify = () =>
		verifyPreviewWorkers(
			f.slot,
			f.release,
			uid,
			manifest,
			ingressClassName,
			kube,
		);
	assert.equal((await verify()).workerCount, 1);
	liveClass = "unexpected-nginx";
	await assert.rejects(verify, /PREVIEW_LIVE_WORKER_MISMATCH/);
});

test("the selected preview projects only the directory snapshot key into the API", () => {
	const secretName = "selected-directory-runtime";
	const volumeName = "directory-snapshot-token";
	for (const [namespace, oidc, expected] of [
		["agent-infra-preview-p2", true, true],
		["agent-infra-preview-p2", false, false],
		["agent-infra", true, false],
	]) {
		const manifest = execFileSync(
			"helm",
			[
				"template",
				"agent-infra",
				chart,
				"--namespace",
				namespace,
				"--kube-version",
				"1.36.6",
				"--set",
				`secrets.directoryRuntime=${secretName}`,
				"--set",
				"worker.nativeMetadataGateway.enabled=false",
				...(oidc
					? [
							"--set",
							"platformApi.oidcClientSecretRef.name=selected-oidc,platformApi.oidcClientSecretRef.key=client-secret",
						]
					: []),
			],
			{ encoding: "utf8" },
		);
		const workloads = parseAllDocuments(manifest)
			.map((doc) => doc.toJSON())
			.filter((doc) => doc?.spec?.template?.spec);
		const users = workloads
			.filter(({ spec }) =>
				spec.template.spec.volumes?.some(
					(volume) => volume.secret?.secretName === secretName,
				),
			)
			.map(({ metadata }) => metadata.name)
			.sort();
		assert.deepEqual(
			users,
			expected
				? ["agent-infra-api", "agent-infra-directory"]
				: ["agent-infra-directory"],
		);
		const pod = workloads.find((doc) => doc.metadata.name === "agent-infra-api")
			.spec.template.spec;
		assert.equal(
			pod.volumes.some(
				(volume) => volume.name === "native-metadata-worker-token",
			),
			false,
		);
		if (!expected) continue;
		assert.deepEqual(
			pod.volumes.filter((volume) => volume.secret?.secretName === secretName),
			[
				{
					name: volumeName,
					secret: {
						secretName,
						defaultMode: 0o440,
						items: [{ key: "read-token", path: "read-token" }],
					},
				},
			],
		);
		const containers = [...pod.containers, ...(pod.initContainers ?? [])];
		assert.deepEqual(
			containers.flatMap(({ name, volumeMounts }) =>
				(volumeMounts ?? [])
					.filter((mount) => mount.name === volumeName)
					.map((mount) => [name, mount]),
			),
			[
				[
					"platform-api",
					{
						name: volumeName,
						mountPath: "/var/run/agent-infra/directory-snapshot",
						readOnly: true,
					},
				],
			],
		);
	}
});

test("SDK startup credential resolution is scoped to the preview API", () => {
	for (const [namespace, expected] of [
		["agent-infra", false],
		["agent-infra-preview-p2", true],
	]) {
		const manifest = execFileSync(
			"helm",
			[
				"template",
				"fixture",
				chart,
				"--namespace",
				namespace,
				"--set",
				"files.enabled=true",
				"--set",
				"postgres.bootstrapInstallationId=" + installationId,
				"--show-only",
				"templates/api.yaml",
			],
			{ encoding: "utf8" },
		);
		assert.equal(
			manifest.includes("PLATFORM_API_VERIFY_FILE_SDK_CREDENTIALS"),
			expected,
		);
	}
});

test("the rendered preview probe rejects an old SDK image and still accepts an old fixed-file image", async (t) => {
	const manifest = execFileSync(
		"helm",
		[
			"template",
			"fixture",
			chart,
			"--namespace",
			"agent-infra-preview-p5",
			"--set",
			"files.enabled=true",
			"--set",
			"postgres.bootstrapInstallationId=" + installationId,
			"--show-only",
			"templates/api.yaml",
		],
		{ encoding: "utf8" },
	);
	const deployment = parseAllDocuments(manifest)
		.map((doc) => doc.toJSON())
		.find((doc) => doc.kind === "Deployment");
	const [command, ...args] =
		deployment.spec.template.spec.containers[0].readinessProbe.exec.command;
	assert.equal(command, "node");
	const work = mkdtempSync(join(tmpdir(), "preview-file-probe-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	let verified = false;
	const requests = [];
	const server = createServer((request, response) => {
		requests.push(request.url);
		if (verified)
			response.setHeader("x-agent-infra-file-sdk-credentials", "verified");
		response.end("healthy");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => new Promise((resolve) => server.close(resolve)));
	const port = server.address().port;
	const config = join(work, "file-deployment.json");
	const fixed = { storage: { credentialsFile: "/opaque/static-path" } };
	const sdk = { storage: {} };
	const sdkCheckpoints = { ...fixed, checkpoints: {} };
	for (const [files, marker, expected] of [
		[fixed, false, 0],
		[sdk, false, 1],
		[sdk, true, 0],
		[sdkCheckpoints, false, 1],
		[sdkCheckpoints, true, 0],
	]) {
		verified = marker;
		writeFileSync(config, JSON.stringify(files));
		const child = spawn(process.execPath, args, {
			env: {
				PORT: String(port),
				PLATFORM_API_FILE_DEPLOYMENT_CONFIGURATION_FILE: config,
			},
			stdio: ["ignore", "ignore", "pipe"],
		});
		const errors = [];
		child.stderr.on("data", (chunk) => errors.push(chunk.toString()));
		const [exit] = await once(child, "close");
		assert.equal(exit, expected);
		assert.equal(
			errors.join(""),
			expected ? "PREVIEW_FILE_STORAGE_NOT_READY\n" : "",
		);
	}
	assert.deepEqual(requests, Array(5).fill("/healthz"));
});

test("Claude Paseo target admission requires the installed release and current Agent before any write", (t) => {
	const f = fixture(t, "p2");
	const target = {
		agentId: "named-claude",
		configurationRevision: 4,
		imageDigest: digest,
		templateId: "claude",
		namespaceUid: uid,
	};
	const scope = {
		namespace: f.namespace,
		userIds: ["authorized-non-owner"],
		validUntil: Date.now() + 60_000,
		claudePaseo: target,
	};
	const release = "agent-infra";
	let installed = [
		{ name: release, namespace: f.namespace, status: "deployed" },
	];
	let values = {};
	const authoritative = {
		kind: "standard",
		templateId: "claude",
		imageDigest: digest,
		revision: 4,
	};
	let actual = authoritative;
	let reads = 0;
	const helm = ([verb]) => {
		assert.ok(["list", "get"].includes(verb));
		return JSON.stringify(verb === "list" ? installed : values);
	};
	const kube = ([verb, kind, ...args]) => {
		if (verb === "get" && kind === "namespace") return uid;
		if (verb === "get" && kind === "pods")
			return JSON.stringify({
				items: [
					{
						metadata: { namespace: f.namespace, name: "api-a" },
						status: { conditions: [{ type: "Ready", status: "True" }] },
					},
				],
			});
		assert.equal(verb, "exec");
		assert.equal(args.at(-3), target.agentId);
		assert.equal(args.at(-2), target.templateId);
		assert.equal(args.at(-1), String(scope.validUntil));
		assert.ok(args.at(-4).includes("readStandardTemplateReleaseAuthority"));
		assert.ok(!args.includes(scope.userIds[0]));
		reads++;
		return JSON.stringify(actual);
	};
	const verify = () =>
		verifyPreviewClaudePaseoTarget(scope, release, kube, helm);
	installed = [];
	assert.throws(verify, /PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID/);
	assert.equal(reads, 0);
	installed = [{ name: release, namespace: f.namespace, status: "deployed" }];
	values = {
		configuration: {
			api: { "standard-template-target.json": "legacy-release" },
		},
	};
	assert.throws(verify, /PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID/);
	assert.equal(reads, 0);
	values = {};
	for (const stale of [
		null,
		{ ...authoritative, revision: 3 },
		{ ...authoritative, imageDigest: "sha256:" + "f".repeat(64) },
	]) {
		actual = stale;
		assert.throws(verify, /PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID/);
	}
	actual = authoritative;
	assert.doesNotThrow(verify);
});

test("verified Claude Paseo release requires the adopted projection in every ready API and Worker Pod", async (t) => {
	const f = fixture(t, "p2");
	const binding = Buffer.from("exact adopted candidate");
	const sha256 = createHash("sha256").update(binding).digest("hex");
	const reports = new Map([
		["platform-api", sha256],
		["platform-worker", sha256],
	]);
	const pods = new Set(reports.keys());
	const kube = ([verb, kind, ...args]) => {
		if (verb === "get" && kind === "namespace") return uid;
		if (verb === "get" && kind === "secret")
			return JSON.stringify({
				kind: "Secret",
				immutable: true,
				metadata: { namespace: f.namespace, name: args[0], uid },
				data: {
					"claude-paseo-candidate-binding.json": binding.toString("base64"),
				},
			});
		if (verb === "get" && kind === "pods") {
			const role = args[args.indexOf("-l") + 1].split("component=")[1];
			return JSON.stringify({
				items: pods.has(role)
					? [
							{
								metadata: { namespace: f.namespace, name: role + "-fixture" },
								spec: {
									volumes: [
										{
											name: "configuration",
											secret: { secretName: role + "-configuration" },
										},
									],
									containers: [
										{
											name: role,
											image: f.target + "/" + role + "@" + digest,
											volumeMounts: [
												{
													name: "configuration",
													mountPath:
														role === "platform-worker"
															? "/var/run/agent-infra/deployment"
															: "/app/deployment",
												},
											],
										},
									],
								},
								status: { conditions: [{ type: "Ready", status: "True" }] },
							},
						]
					: [],
			});
		}
		assert.equal(verb, "exec");
		return JSON.stringify(reports.get(args.at(-1)) ?? null);
	};
	const verify = () =>
		verifyLivePreviewClaudePaseo(
			f.slot,
			f.release,
			uid,
			binding.toString("base64"),
			kube,
		);
	await verify();
	for (const role of reports.keys()) {
		pods.delete(role);
		await assert.rejects(verify, /PREVIEW_LIVE_CLAUDE_PASEO_MISMATCH/);
		pods.add(role);
		reports.set(role, null);
		await assert.rejects(verify, /PREVIEW_LIVE_CLAUDE_PASEO_MISMATCH/);
		reports.set(role, "e".repeat(64));
		await assert.rejects(verify, /PREVIEW_LIVE_CLAUDE_PASEO_MISMATCH/);
		reports.set(role, sha256);
	}
	await verify();
});

test("preview selects one protected p3 stdio target without declaring it to a pending role", async (t) => {
	const f = fixture(t, "p3");
	f.release.source.releaseRun = 121;
	f.release.source.attempt = 2;
	const path = "environments/p3/operator/paseo-stdio-candidate.json";
	const scope = {
		schemaVersion: 1,
		namespace: f.namespace,
		source: sha,
		releaseRun: 121,
		attempt: 2,
		validUntil: Date.now() + 60_000,
		userIds: ["candidate-user"],
	};
	const target = {
		slot: "p3",
		clusterUid: uid,
		namespaceUid: uid,
		installationId,
		agentId: "candidate-agent",
		configurationRevision: 4,
		runtimeRevision: 3,
		templateId: "pi",
		imageDigest: digest,
		transport: "paseo-sdk-pod",
		provider: "pi",
		paseoVersion: "0.17.4",
		sessionLayout: "session-sandbox",
	};
	f.config(path, { scope, target });
	const pending = await renderPreviewValues(f.slot, f.release, {
		pending: true,
		expectedUid: uid,
	});
	assert.deepEqual(pending.paseoStdioSelection, { scope, target });
	for (const role of ["api", "worker"]) {
		const config = pending.values.configuration[role];
		assert.equal(config["paseo-stdio-candidate-binding.json"], undefined);
		assert.doesNotMatch(
			Buffer.from(config["configuration.mjs"], "base64").toString(),
			/paseoStdioCandidateTarget/u,
		);
	}
	await assert.rejects(
		renderPreviewValues(f.slot, f.release),
		/PREVIEW_PASEO_STDIO_CANDIDATE_INVALID/u,
	);
	for (const selection of [
		{ scope, target: { ...target, slot: "p2" } },
		{ scope, target: { ...target, provider: "codex" } },
		{ scope, target: { ...target, installedRun: 341 } },
		{ scope, target: { ...target, runtimeRevision: undefined } },
		{ scope, target: { ...target, imageDigest: "sha256:" + "f".repeat(64) } },
		{ scope: { ...scope, attempt: 3 }, target },
		{
			scope: { ...scope, userIds: ["candidate-user", "candidate-user"] },
			target,
		},
		{ scope: { ...scope, validUntil: 1 }, target },
	]) {
		f.config(path, selection);
		await assert.rejects(
			renderPreviewValues(f.slot, f.release, { pending: true }),
			/PREVIEW_PASEO_STDIO_CANDIDATE_INVALID/u,
		);
	}
});

test("the real preview Chart mounts the exact named stdio binding and restores ordinary roles", async (t) => {
	const bindingFile = "paseo-stdio-candidate-binding.json";
	const approvalFile = "environments/p3/operator/paseo-stdio-candidate.json";
	t.mock.timers.enable({
		apis: ["Date"],
		now: Date.parse("2026-12-23T15:00:00Z"),
	});
	const clock = t.mock.timers;
	const selectedRelease = p3Release(t);
	selectedRelease.prior.push(selectedRelease.prepare);
	await selectedRelease.execute();
	assert.deepEqual(selectedRelease.dispatches, []);
	assert.deepEqual(selectedRelease.mirrorDispatches, []);
	const release = JSON.parse(readFileSync(selectedRelease.output));
	const { sha, releaseRun, attempt } = release.source;
	const parent = JSON.parse(readFileSync(selectedRelease.parentFile));
	assert.equal(parent.prepareRunId, releaseRun);
	assert.equal(parent.mainSha, selectedRelease.prepare.head_sha);
	assert.equal(parent.sourceSha, sha);
	assert.equal(attempt, selectedRelease.prepare.run_attempt);
	for (const templateId of ["codex", "claude", "pi", "opencode"])
		await t.test(templateId, async (t) => {
			const f = fixture(t, "p3");
			const host = "p3.example.test";
			f.setLane({
				...f.lane,
				productionHosts: ["prod.example.test"],
				standardTemplateRegistry: {
					...f.lane.standardTemplateRegistry,
					endpoint: "https://registry.example",
					imageReferencePrefix: "registry.example",
					authentication: {
						realm: "https://registry.example/token",
						service: "fixture",
					},
					credentialsSecretRef: {
						name: "registry-reader",
						key: "credentials.json",
					},
				},
			});
			const ingressClassName = "fixture-nginx";
			f.config("values-p3.yaml", {
				ingress: { enabled: true, className: ingressClassName },
				configuration: { enabled: true },
				worker: { nativeMetadataGateway: { enabled: true } },
			});
			f.config("values-generic-chart-p3.yaml", {});
			f.config("environments/p3/certificate.json", {
				publicOrigin: `https://${host}`,
				ingress: { host, tlsSecret: "preview-tls" },
				certificates: [
					{
						name: "preview",
						secretName: "preview-tls",
						dnsNames: [host],
						clusterIssuer: "test-issuer",
					},
				],
			});
			f.release = structuredClone(release);
			const digest =
				release.manifests["templates-amd64"].images[templateId].digest;
			const scope = {
				schemaVersion: 1,
				namespace: f.namespace,
				source: sha,
				releaseRun,
				attempt,
				validUntil: Date.now() + 600_000,
				userIds: ["test-user"],
			};
			const imageRepository = `${f.target}/agent-runtime-${templateId}`;
			const target = {
				slot: "p3",
				clusterUid: uid,
				namespaceUid: uid,
				installationId,
				agentId: "named-agent",
				configurationRevision: 4,
				runtimeRevision: 3,
				imageDigest: digest,
				templateId,
				transport: "paseo-sdk-pod",
				provider: templateId,
				paseoVersion: "0.17.4",
				sessionLayout: "session-sandbox",
			};
			const context = {
				sourceCommit: sha,
				clusterUid: uid,
				namespace: f.namespace,
				namespaceUid: uid,
				installationId,
			};
			const driver = templateId === "opencode" ? "acp" : templateId;
			const candidate = {
				schemaVersion: 1,
				templateId,
				imageDigest: digest,
				sourceCommit: sha,
				configurationRevision: "template-1",
				modelId: "real-model-fixture",
				executionId: "execution-fixture",
				validatedAt: Date.now(),
				driver,
				evidenceKind: "real-runtime-model",
				status: "passed",
				validUntil: Date.now() + 600_000,
			};
			const transportEvidence =
				templateId === "opencode"
					? "original-acp-driver-session"
					: `original-${templateId}-driver-session`;
			const measurement = {
				...candidate,
				scope: "isolated-template-real-model",
				terminalStatus: "completed",
				modelFactSource: "protected-driver-journal",
				modelOperationCount: 1,
				transport: target.transport,
				transportEvidence,
				validationTarget: context,
			};
			const validationFile = f.material("candidate.json", candidate);
			const preflight = {
				...measurement,
				provider: templateId,
				paseoVersion: target.paseoVersion,
				sessionLayout: target.sessionLayout,
				stdioRelaySha256: "c".repeat(64),
			};
			const preflightFile = f.material(
				"candidate-preflight.json",
				templatePreflightValidationReceipt(preflight),
			);
			const expected = {
				schemaVersion: 1,
				sourceSha: sha,
				minValidityMs: 60_000,
				templates: [
					{
						templateId,
						driver,
						imageDigest: digest,
						modelId: candidate.modelId,
						configurationRevision: candidate.configurationRevision,
						transport: target.transport,
						validationFile,
						preflightFile,
						paseoStdio: true,
					},
				],
			};
			const record = await readSingleAgentTemplateValidationInput(
				expected,
				templateId,
				context,
			);
			assert.equal(record.preflight.schemaVersion, 4);
			const oldPreflightFile = f.material(
				"legacy-preflight.json",
				templatePreflightValidationReceipt(measurement),
			);
			await assert.rejects(
				readSingleAgentTemplateValidationInput(
					{
						...expected,
						templates: [
							{ ...expected.templates[0], preflightFile: oldPreflightFile },
						],
					},
					templateId,
					context,
				),
				/PREFLIGHT_TRANSPORT_INVALID/u,
			);
			const capacity = {
				schemaVersion: 1,
				imageDigest: digest,
				resourceProfileRef: "preview",
				resourceConfigurationHash: "d".repeat(64),
				maximumConcurrentExecutions: 1,
				conformanceEvidenceHash: "e".repeat(64),
			};
			const encode = (value) =>
				Buffer.from(JSON.stringify(value)).toString("base64");
			let browserBinding;
			let browserPath;
			if (templateId === "claude") {
				const browser = {
					slot: "p3",
					clusterUid: uid,
					namespaceUid: uid,
					installationId,
					agentId: target.agentId,
					configurationRevision: 4,
					templateId,
					transport: target.transport,
					imageDigest: digest,
					browserDeclarationSha256: parent.browserDeclarationSha256,
				};
				browserPath = f.material(
					"config/worker/browser-conformance-candidate.json",
					{ ...scope, claudePaseo: browser },
				);
				const classic = await readSingleAgentTemplateValidationInput(
					{
						...expected,
						templates: [
							{
								...expected.templates[0],
								paseoStdio: undefined,
								preflightFile: oldPreflightFile,
							},
						],
					},
					templateId,
					context,
				);
				browserBinding = encode({
					schemaVersion: 1,
					target: browser,
					scope,
					imageRepository,
					capacity,
					validation: adoptTemplateValidationV2({
						...classic,
						context,
						adoptedAt: Date.now(),
					}),
					preflight: classic.preflightBytes.toString("base64"),
				});
				target.browserScopeSha256 = createHash("sha256")
					.update(JSON.stringify({ target: browser, scope }))
					.digest("hex");
			}
			const readOnlyConnectionAction = {
				schemaVersion: 1,
				serviceRef: "read-service",
				contract: { ref: "contract", revision: "1" },
				effect: "READ",
				actionId: "workspace.read@v1",
				executeToolSha256: "9".repeat(64),
			};
			const selected = f.config(approvalFile, {
				scope,
				target,
				readOnlyConnectionAction,
			});
			// Identical images do not establish the Prepare run or attempt.
			for (const drift of [
				{ releaseRun: releaseRun + 1 },
				{ attempt: attempt + 1 },
			]) {
				await assert.rejects(
					renderPreviewValues(
						f.slot,
						{ ...release, source: { ...release.source, ...drift } },
						{ pending: true, expectedUid: uid },
					),
					/PREVIEW_(?:CLAUDE_PASEO|PASEO_STDIO)_CANDIDATE_INVALID/u,
				);
			}
			const expectedBinding = encode({
				schemaVersion: 1,
				target: { ...target, installedRun: 321, installedAttempt: 1 },
				scope,
				imageRepository,
				capacity,
				validation: adoptTemplateValidationV2({
					...record,
					context,
					adoptedAt: Date.now(),
				}),
				preflight: record.preflightBytes.toString("base64"),
			});
			const render = (options) =>
				renderPreviewChart({
					slot: f.slot,
					release: f.release,
					chart,
					work: f.root,
					ingressClassName,
					skillHubEnabled: false,
					options,
					helm: (args) =>
						execFileSync("helm", args, {
							encoding: "utf8",
							stdio: ["ignore", "pipe", "pipe"],
						}),
					kube: () =>
						JSON.stringify({ serverVersion: { gitVersion: "v1.36.0" } }),
				});
			const valid = {
				candidateBinding: browserBinding,
				paseoStdioBinding: expectedBinding,
				paseoStdioWriter: { runId: "321", attempt: "1" },
				candidateAdoptionToken: "8".repeat(64),
			};
			await assert.rejects(
				render({ ...valid, paseoStdioWriter: { runId: "320", attempt: "1" } }),
				/PREVIEW_PASEO_STDIO_CANDIDATE_INVALID/u,
			);
			const deployed = await render(valid);
			const secrets = deployed.documents.filter(
				(object) => object.kind === "Secret" && object.data?.[bindingFile],
			);
			assert.equal(secrets.length, 2);
			for (const secret of secrets) {
				assert.equal(secret.data[bindingFile], expectedBinding);
				const config = Buffer.from(
					secret.data["configuration.mjs"],
					"base64",
				).toString("utf8");
				assert.match(config, /paseoStdioCandidateTarget/u);
				assert.equal(
					config.includes("paseoReadOnlyConnectionAction"),
					secret.metadata.name.includes("-worker-"),
				);
			}
			const version = (n) =>
				"aaaaaaaa-aaaa-aaaa-aaaa-" + String(n).padStart(12, "0");
			const index = p3Stages.indexOf(templateId);
			const base = parsePreviewConfigurationPackage({
				schemaVersion: 1,
				slot: "p3",
				version: version(index),
				sourceSha: "c".repeat(40),
				namespace: f.namespace,
				namespaceUid: uid,
				installationId,
				files: Object.fromEntries(
					[
						"values-p3.yaml",
						"values-generic-chart-p3.yaml",
						"environments/p3/lane.json",
						".secrets/p3/secrets.json",
						".secrets/p3/material/installation.json",
					].map((file) => [file, readFileSync(join(f.root, file), "base64")]),
				),
			});
			const browserFile =
				".secrets/p3/config/worker/browser-conformance-candidate.json";
			const named = parsePreviewConfigurationPackage({
				...base,
				version: version(index + 1),
				files: {
					...base.files,
					[approvalFile]: readFileSync(selected, "base64"),
					...(browserPath && {
						[browserFile]: readFileSync(browserPath, "base64"),
					}),
				},
			});
			const previous = { value: base, stage: p3Stages[index - 1] };
			const active = { value: named, stage: templateId };
			const withdrawn = { ...base, version: version(index + 2) };
			assert.equal(p3PackageStage(named, previous), templateId);
			assert.throws(() => p3PackageStage(named));
			assert.throws(() =>
				p3PackageStage(named, { ...previous, stage: "withdraw-opencode" }),
			);
			assert.throws(() =>
				p3PackageStage(
					{
						...withdrawn,
						files: { ...withdrawn.files, "values-p3.yaml": "ZHg=" },
					},
					active,
				),
			);
			let writes = 0;
			assert.throws(
				() =>
					provisionPreviewConfigurationPackage(named, () => {
						writes++;
					}),
				/PREVIEW_P3_RECOVERY_UNPROVEN/u,
			);
			assert.equal(writes, 0);
			clock.setTime(scope.validUntil - 1);
			assert.throws(() => p3PackageStage(withdrawn, active));
			for (const time of [scope.validUntil, scope.validUntil + 1]) {
				clock.setTime(time);
				assert.throws(() => p3PackageStage(named, previous));
				assert.equal(
					p3PackageStage(withdrawn, active),
					"withdraw-" + templateId,
				);
				// Installed record parsing uses the original adoption time. The
				// expired candidate must not be admitted again as a new selection.
				const installed = parsePaseoStdioCandidateBindingV1(
					JSON.parse(Buffer.from(expectedBinding, "base64")),
				);
				const browser =
					browserBinding &&
					parseClaudePaseoCandidateBindingV1(
						JSON.parse(Buffer.from(browserBinding, "base64")),
					);
				assertPaseoStdioBrowserScopeV1(installed, browser);
				if (browser) {
					assert.throws(() =>
						assertPaseoStdioBrowserScopeV1(installed, {
							...browser,
							scope: { ...browser.scope, validUntil: time + 1 },
						}),
					);
					assert.throws(() =>
						p3PackageStage(
							{
								...withdrawn,
								files: {
									...withdrawn.files,
									[browserFile]: named.files[browserFile],
								},
							},
							active,
						),
					);
				}
				await assert.rejects(
					renderPreviewValues(f.slot, release, {
						pending: true,
						expectedUid: uid,
					}),
					/CANDIDATE_INVALID/u,
				);
			}
			unlinkSync(selected);
			if (browserPath) unlinkSync(browserPath);
			const ordinary = await render();
			assert.ok(
				ordinary.documents.every((object) => !object.data?.[bindingFile]),
			);
		});
});
