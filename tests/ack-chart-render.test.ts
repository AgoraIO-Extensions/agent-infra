import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseAllDocuments } from "yaml";
import { compareChartManifestsV1 } from "../deploy/ack/compare-chart.ts";
import { verifyClaudePaseoRoleProjection } from "../deploy/ack/preview-chart.ts";
import { previewCandidateRoleAssemblyV1 } from "../packages/model-catalog/src/preview-candidate-adoption.ts";
import { productionChartValues } from "./fixtures/ack-chart-values.ts";
import { renderAckChart } from "./support/ack-chart.ts";

const b64 = (value: string) => Buffer.from(value).toString("base64");
const image = `registry.example.test/image@sha256:${"a".repeat(64)}`;

test("candidate adoption reads the distinct role configuration mounts from the rendered chart", () => {
	const fixture = productionChartValues();
	const binding = b64("synthetic candidate binding");
	const scope = b64("synthetic Worker Scope");
	const values = {
		...fixture,
		configuration: {
			...fixture.configuration,
			api: {
				...fixture.configuration.api,
				"claude-paseo-candidate-binding.json": binding,
			},
			worker: {
				...fixture.configuration.worker,
				"claude-paseo-candidate-binding.json": binding,
				"browser-conformance-candidate.json": scope,
			},
		},
		worker: { nativeMetadataGateway: { enabled: true } },
	};
	const documents = render(values);
	verifyClaudePaseoRoleProjection(documents, binding, scope);
	for (const role of ["api", "worker"] as const) {
		const name = `platform-${role}` as const;
		const pod = documents.find(
			(object) =>
				object.kind === "Deployment" &&
				object.metadata.name === `agent-infra-${role}`,
		).spec.template;
		const mount = previewCandidateRoleAssemblyV1(pod, name);
		assert.ok(
			mount.configurationSecret.startsWith(`agent-infra-${role}-configuration`),
		);
		const main = pod.spec.containers.find(
			(container: { name: string }) => container.name === name,
		);
		const projection = main.volumeMounts.find(
			(entry: { name: string; subPath?: string }) =>
				entry.name === `${role}-configuration` && !entry.subPath,
		);
		projection.mountPath =
			role === "api" ? "/var/run/agent-infra/deployment" : "/app/deployment";
		assert.throws(
			() => previewCandidateRoleAssemblyV1(pod, name),
			/PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE/u,
		);
	}
	assert.throws(
		() =>
			verifyClaudePaseoRoleProjection(
				render({
					...values,
					worker: { nativeMetadataGateway: { enabled: false } },
				}),
				binding,
				scope,
			),
		/PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID/u,
	);
});

test("private production inputs equal the frozen live release, including hooks", {
	skip:
		!process.env.ACK_CHART_PRODUCTION_VALUES_FILES &&
		!process.env.ACK_CHART_PRODUCTION_BASELINE,
}, () => {
	const files = JSON.parse(
		process.env.ACK_CHART_PRODUCTION_VALUES_FILES ?? "null",
	);
	const baseline = process.env.ACK_CHART_PRODUCTION_BASELINE;
	assert(
		Array.isArray(files) &&
			files.length > 0 &&
			files.every((file) => typeof file === "string"),
	);
	assert(baseline);
	const rendered = spawnSync(
		"helm",
		[
			"template",
			"agent-infra",
			new URL("../deploy/ack/chart", import.meta.url).pathname,
			"-n",
			"agent-infra",
			"--kube-version",
			"v1.36.1",
			...files.flatMap((file) => ["-f", file]),
		],
		{ encoding: "utf8", timeout: 20_000 },
	);
	assert.equal(
		rendered.status,
		0,
		"production Helm render failed; inspect the private inputs locally",
	);
	const comparison = compareChartManifestsV1(
		readFileSync(baseline, "utf8"),
		rendered.stdout,
	);
	assert(comparison.baselineResources > 0);
	assert.deepEqual(comparison.changed, []);
});
function render(values?: unknown) {
	const result = renderAckChart(values);
	assert.equal(result.status, 0, result.stderr);
	return parseAllDocuments(result.stdout)
		.map((document) => {
			assert.equal(document.errors.length, 0);
			return document.toJSON();
		})
		.filter(Boolean);
}

test("a separate Helm history namespace preserves workload identities, hooks and references", () => {
	const workload = "agent-infra";
	const history = "release-history";
	const fixture = productionChartValues();
	const values = {
		...fixture,
		configuration: {
			...fixture.configuration,
			operations: { "configuration.json": b64("{}") },
		},
		operations: {
			enabled: true,
			clusterReads: true,
			configurationSecret: "agent-infra-operations-a1b2c3",
		},
		sessionRuntimeScheduling: {
			enabled: true,
			architecture: "amd64",
			imageCache: {
				required: true,
				entries: [
					{
						images: [
							`ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@sha256:${"a".repeat(64)}`,
						],
						cacheId: "imc-test1",
					},
				],
			},
		},
		imageCaches: { enabled: true, images: [image], pullSecret: "pull-secret" },
		postgres: {
			enabled: true,
			adminUser: "bootstrap_admin",
			initialDatabase: "postgres",
			adminSecret: "db-admin",
			initializationSecret: "db-init",
			bootstrapInstallationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
		},
		images: { postgres: image },
		migrations: { enabled: true },
		directory: { runtimeDatabaseRole: "directory_runtime" },
		smokeTest: { enabled: true },
		chartSecrets: {
			enabled: true,
			items: { "db-admin": { data: { password: b64("fixture") } } },
		},
	};
	const clusterKinds = new Set([
		"ClusterRole",
		"ClusterRoleBinding",
		"ImageCache",
		"MutatingAdmissionPolicy",
		"MutatingAdmissionPolicyBinding",
		"ValidatingAdmissionPolicy",
		"ValidatingAdmissionPolicyBinding",
	]);
	for (const databaseOnly of [false, true]) {
		const input = { ...values, bootstrap: { databaseOnly } };
		const normal = renderAckChart(input);
		const separated = renderAckChart(
			{ ...input, workloadNamespace: workload },
			history,
		);
		assert.equal(normal.status, 0, normal.stderr);
		assert.equal(separated.status, 0, separated.stderr);
		const parse = (text: string) =>
			parseAllDocuments(text)
				.map((item) => item.toJSON())
				.filter(Boolean);
		const original = parse(normal.stdout);
		const moved = parse(separated.stdout);
		assert(original.some((item) => item.kind === "StatefulSet"));
		if (!databaseOnly) {
			assert(
				original.some(
					(item) =>
						item.kind === "Job" && item.metadata.annotations?.["helm.sh/hook"],
				),
			);
			assert(original.some((item) => item.kind === "ImageCache"));
			assert(
				original.some(
					(item) =>
						item.metadata.annotations?.["meta.helm.sh/release-namespace"] ===
						workload,
				),
			);
			assert(original.some((item) => item.kind === "ClusterRoleBinding"));
		}
		for (const resource of original) {
			if (!clusterKinds.has(resource.kind))
				resource.metadata.namespace ??= workload;
			if (resource.metadata.annotations?.["meta.helm.sh/release-namespace"])
				resource.metadata.annotations["meta.helm.sh/release-namespace"] =
					history;
		}
		assert.deepEqual(moved, original);
	}
	assert.notEqual(
		renderAckChart({ workloadNamespace: "not_a_namespace" }, history).status,
		0,
	);
});

test("defaults use external configuration and render no environment-owned resources", () => {
	const documents = render();
	for (const kind of [
		"Secret",
		"ConfigMap",
		"Certificate",
		"Issuer",
		"ImageCache",
		"Job",
		"Pod",
	])
		assert(!documents.some((resource) => resource.kind === kind), kind);
});

test("external file credentials are projected only into Platform API", () => {
	const ref = { name: "preview-file-storage" };
	const baseline = render({ files: { enabled: true } });
	const documents = render({
		files: { enabled: true, storageCredentialsSecretRef: ref },
	});
	const pod = documents.find(
		(item) =>
			item.kind === "Deployment" && item.metadata.name === "agent-infra-api",
	).spec.template.spec;
	const api = pod.containers.find(
		(container) => container.name === "platform-api",
	);
	const name = "file-storage-credentials";
	assert.deepEqual(
		pod.volumes.find((volume) => volume.name === name),
		{
			name,
			secret: {
				secretName: ref.name,
				items: [
					{
						key: "file-api-credentials.json",
						path: "file-api-credentials.json",
					},
					{
						key: "checkpoint-api-credentials.json",
						path: "checkpoint-api-credentials.json",
					},
				],
			},
		},
	);
	assert.deepEqual(
		api.volumeMounts.find((mount) => mount.name === name),
		{
			name,
			mountPath: "/var/run/agent-infra/file-storage",
			readOnly: true,
		},
	);
	assert.deepEqual(
		api.env.find(
			(entry) =>
				entry.name === "PLATFORM_API_FILE_STORAGE_CREDENTIALS_PROJECTED",
		),
		{
			name: "PLATFORM_API_FILE_STORAGE_CREDENTIALS_PROJECTED",
			value: "true",
		},
	);
	// The sole new volume, mount and environment variable belong to the API container.
	pod.volumes = pod.volumes.filter((volume) => volume.name !== name);
	api.volumeMounts = api.volumeMounts.filter((mount) => mount.name !== name);
	api.env = api.env.filter(
		(entry) => entry.name !== "PLATFORM_API_FILE_STORAGE_CREDENTIALS_PROJECTED",
	);
	assert.deepEqual(documents, baseline);
	assert.deepEqual(
		render({ files: { storageCredentialsSecretRef: ref } }),
		render(),
	);
	for (const invalid of [
		{},
		{ name: "" },
		{ name: "bad..name" },
		{ ...ref, key: "arbitrary" },
	]) {
		assert.notEqual(
			renderAckChart({
				files: { enabled: true, storageCredentialsSecretRef: invalid },
			}).status,
			0,
		);
	}
});

test("external file credentials cannot alias ordinary configuration or a Helm Secret", () => {
	const fixture = productionChartValues();
	const workerName = render(fixture)
		.find(
			(item) =>
				item.kind === "Deployment" &&
				item.metadata.name === "agent-infra-worker",
		)
		.spec.template.spec.volumes.find(
			(volume) => volume.name === "worker-configuration",
		).secret.secretName;
	for (const [name, values] of [
		["agent-infra-worker-configuration", {}],
		["agent-infra-api-configuration", {}],
		[workerName, fixture],
		[
			"preview-file-storage",
			{
				chartSecrets: {
					enabled: true,
					items: {
						"preview-file-storage": {
							data: { "file-api-credentials.json": b64("{}") },
						},
					},
				},
			},
		],
	] as const) {
		const rendered = renderAckChart({
			...values,
			files: { enabled: true, storageCredentialsSecretRef: { name } },
		});
		assert.notEqual(rendered.status, 0);
		assert.match(
			rendered.stderr,
			/storageCredentialsSecretRef requires a dedicated external Secret/,
		);
	}
});

test("PostgreSQL serves TLS on the existing Service and preserves the original HBA", () => {
	const postgres = {
		enabled: true,
		dashboardTlsKeyOnVolume: true,
		initializationSecret: "db-init",
	};
	const tlsSecretRef = { name: "preview-db-tls" };
	const tlsReadOnly = { user: "checkpoint_reader", database: "platform_test" };
	for (const databaseOnly of [false, true]) {
		const bootstrap = { databaseOnly };
		const baseline = render({ postgres, bootstrap });
		const documents = render({
			postgres: { ...postgres, tlsSecretRef, tlsReadOnly },
			bootstrap,
		});
		const find = (kind: string, name: string) =>
			documents.find(
				(item) => item.kind === kind && item.metadata.name === name,
			);
		const template = find("StatefulSet", "agent-infra-postgres").spec.template;
		const pod = template.spec;
		const [pg] = pod.containers;
		assert.equal(pod.securityContext.fsGroup, 999);
		assert.deepEqual(pg.args, [
			"-c",
			"ssl=on",
			"-c",
			"ssl_cert_file=/var/run/agent-infra/postgres-tls/tls.crt",
			"-c",
			"ssl_key_file=/var/run/agent-infra/postgres-tls/tls.key",
			"-c",
			"hba_file=/var/run/agent-infra/postgres-hba/pg_hba.conf",
		]);
		const tls = {
			name: "postgres-tls",
			secret: {
				secretName: tlsSecretRef.name,
				defaultMode: 0o640,
				items: [
					{ key: "tls.crt", path: "tls.crt" },
					{ key: "tls.key", path: "tls.key" },
				],
			},
		};
		const hba = {
			name: "postgres-hba",
			configMap: { name: "agent-infra-postgres-hba" },
		};
		assert.deepEqual(pod.volumes.slice(-2), [tls, hba]);
		assert.deepEqual(pg.volumeMounts.slice(-2), [
			{
				name: tls.name,
				mountPath: "/var/run/agent-infra/postgres-tls",
				readOnly: true,
			},
			{
				name: hba.name,
				mountPath: "/var/run/agent-infra/postgres-hba",
				readOnly: true,
			},
		]);
		const policy = find("ConfigMap", hba.configMap.name);
		assert.match(
			policy.data["pg_hba.conf"],
			/hostssl "platform_test" "checkpoint_reader" 127\.0\.0\.1\/32 scram-sha-256/,
		);
		assert.match(
			policy.data["pg_hba.conf"],
			/include "\/var\/lib\/postgresql\/data\/pgdata\/pg_hba\.conf"\s*$/,
		);
		assert.equal(
			template.metadata.annotations["checksum/postgres-hba"],
			createHash("sha256").update(policy.data["pg_hba.conf"]).digest("hex"),
		);
		delete template.metadata.annotations;
		delete pg.args;
		pod.volumes.splice(-2);
		pg.volumeMounts.splice(-2);
		assert.deepEqual(
			documents.filter((document) => document !== policy),
			baseline,
		);
	}
	assert(
		!render({ postgres: { ...postgres, tlsSecretRef } }).some(
			(item) => item.metadata.name === "agent-infra-postgres-hba",
		),
	);
	for (const invalid of [
		{ ...postgres, tlsSecretRef: {} },
		{ ...postgres, tlsReadOnly },
		{
			...postgres,
			tlsSecretRef,
			tlsReadOnly: { ...tlsReadOnly, user: "agent_infra" },
		},
		{
			...postgres,
			tlsSecretRef,
			tlsReadOnly: { ...tlsReadOnly, user: "all role" },
		},
	]) {
		assert.notEqual(renderAckChart({ postgres: invalid }).status, 0);
	}
});

test("directory source updates roll the directory with externally managed Secrets", () => {
	const values = {
		chartSecrets: { enabled: false },
		directorySource: { files: { "source.ts": "export const revision = 1;" } },
	};
	const before = render(values);
	values.directorySource.files["source.ts"] = "export const revision = 2;";
	const after = render(values);
	for (const name of [
		"agent-infra-directory",
		"agent-infra-api",
		"agent-infra-worker",
	]) {
		const podTemplate = (resources) =>
			resources.find(
				(resource) =>
					resource.kind === "Deployment" && resource.metadata.name === name,
			).spec.template;
		if (name === "agent-infra-directory") {
			assert.notDeepEqual(podTemplate(before), podTemplate(after));
			assert.equal(
				podTemplate(after).metadata.annotations?.[
					"agent-infra.agora.io/secrets-checksum"
				],
				undefined,
			);
		} else {
			assert.deepEqual(podTemplate(before), podTemplate(after));
		}
	}
});

test("production shape renders configuration, credentials, certificates, directory, caches and hooks", () => {
	const values = {
		...productionChartValues(),
		oidc: { administratorUserIds: ["00000000-0000-4000-8000-000000000001"] },
		files: { enabled: true },
		worker: {
			fileBridge: { enabled: true },
			nativeMetadataGateway: { enabled: true },
			piSessionPlacement: false,
		},
		operations: {
			enabled: true,
			clusterReads: true,
			configurationSecret: "fixture-operations",
		},
		chartSecrets: {
			enabled: true,
			items: {
				"agent-infra-platform-database": {
					type: "Opaque",
					keep: true,
					data: { url: b64("synthetic-database-input") },
				},
			},
		},
		directorySource: { files: { "source.ts": "export const source = {};" } },
		certificates: [
			{
				name: "fixture-web",
				secretName: "fixture-web-tls",
				dnsNames: ["platform.example.test"],
				clusterIssuer: "fixture-issuer",
			},
		],
		imageCaches: { enabled: true, images: [image] },
		smokeTest: { enabled: true },
		migrations: { enabled: true, activeDeadlineSeconds: 600 },
		web: { preStopSleepSeconds: 5 },
	};
	values.configuration.operations = { "configuration.json": b64("{}") };
	const documents = render(values);
	for (const kind of [
		"Secret",
		"ConfigMap",
		"Certificate",
		"ImageCache",
		"Job",
		"Pod",
	])
		assert(
			documents.some((resource) => resource.kind === kind),
			kind,
		);
	const api = documents.find(
		(resource) =>
			resource.kind === "Deployment" &&
			resource.metadata.name === "agent-infra-api",
	);
	const config = documents.find(
		(resource) =>
			resource.kind === "Secret" &&
			resource.metadata.name.startsWith("agent-infra-api-configuration-"),
	);
	assert(config.immutable);
	assert(
		api.spec.template.spec.volumes.some(
			(volume) => volume.secret?.secretName === config.metadata.name,
		),
	);
	assert.equal(
		documents.filter((resource) => resource.kind === "Job").length,
		2,
	);
	const worker = documents.find(
		(resource) =>
			resource.kind === "Deployment" &&
			resource.metadata.name === "agent-infra-worker",
	);
	assert(
		worker.spec.template.spec.containers[0].env.some(
			(entry) => entry.name === "PLATFORM_WORKER_FILE_EXCHANGE_ORIGIN",
		),
	);
	const next = structuredClone(values);
	next.configuration.api["configuration.mjs"] = b64(
		"export const fixture = 2;",
	);
	const nextDocuments = render(next);
	const nextConfig = nextDocuments.find(
		(resource) =>
			resource.kind === "Secret" &&
			resource.metadata.name.startsWith("agent-infra-api-configuration-"),
	);
	assert.notEqual(config.metadata.name, nextConfig.metadata.name);
	const workerConfig = (resources) =>
		resources.find(
			(resource) =>
				resource.kind === "Secret" &&
				resource.metadata.name.startsWith("agent-infra-worker-configuration-"),
		);
	assert.equal(
		workerConfig(documents).metadata.name,
		workerConfig(nextDocuments).metadata.name,
	);
	assert.equal(
		documents.find((resource) => resource.kind === "ImageCache").spec.images[0],
		image,
	);
});

const workspaceCheckpointProfile = {
	namespace: "agent-infra",
	templateImage: `registry.example.test/pi@sha256:${"a".repeat(64)}`,
	initImage: `registry.example.test/worker@sha256:${"b".repeat(64)}`,
	volumeBytes: 16 * 1024 ** 3,
	ephemeralStorageBytes: 20 * 1024 ** 3,
};

test("rejects a Pi checkpoint profile with externally managed configuration Secrets", () => {
	const result = renderAckChart({ workspaceCheckpointProfile });
	assert.notEqual(result.status, 0);
	assert.match(
		result.stderr,
		/workspaceCheckpointProfile requires configuration.enabled/,
	);
});

test("Pi checkpoint profile rolls back with both immutable configuration mounts", async () => {
	const previous = productionChartValues();
	previous.configuration.api["api-storage-fixture.json"] = b64("{}");
	const candidate = { ...previous, workspaceCheckpointProfile };
	const mountedConfigurations = (values: unknown) => {
		const documents = render(values);
		return ["api", "worker"].map((role) => {
			const deployment = documents.find(
				(document) =>
					document.kind === "Deployment" &&
					document.metadata.name === `agent-infra-${role}`,
			);
			const volume = deployment.spec.template.spec.volumes.find(
				(volume) => volume.name === `${role}-configuration`,
			);
			const name = volume.secret.secretName;
			const secret = documents.find(
				(document) =>
					document.kind === "Secret" && document.metadata.name === name,
			);
			assert.equal(secret.immutable, true);
			const configuration = Buffer.from(
				secret.data["configuration.mjs"],
				"base64",
			).toString();
			const projection = configuration
				.split("\n")
				.find((line) =>
					line.startsWith("export const workspaceCheckpointProfile="),
				);
			return {
				name,
				profile:
					projection === undefined
						? undefined
						: JSON.parse(
								projection.slice(
									"export const workspaceCheckpointProfile=".length,
									-1,
								),
							),
				storageFixture: secret.data["api-storage-fixture.json"],
			};
		});
	};
	const before = mountedConfigurations(previous);
	const upgraded = mountedConfigurations(candidate);
	const rolledBack = mountedConfigurations(previous);
	assert.deepEqual(
		upgraded.map(({ profile }) => profile),
		[workspaceCheckpointProfile, workspaceCheckpointProfile],
	);
	assert.deepEqual(
		upgraded.map(({ storageFixture }) => storageFixture),
		[b64("{}"), undefined],
	);
	assert.notEqual(upgraded[0].name, before[0].name);
	assert.notEqual(upgraded[1].name, before[1].name);
	assert.deepEqual(rolledBack, before);
	assert.deepEqual(
		rolledBack.map(({ profile }) => profile),
		[undefined, undefined],
	);
	const invalid = renderAckChart({
		...candidate,
		workspaceCheckpointProfile: {
			...workspaceCheckpointProfile,
			namespace: "other",
		},
	});
	assert.notEqual(invalid.status, 0);
	assert.match(invalid.stderr, /namespace must match the workload namespace/);
});

test("executor approvals require an explicit environment allowlist", () => {
	const values = productionChartValues();
	values.worker = {
		executorInstanceStartupApprovals: [
			{
				schemaVersion: 2,
				imageDigest: `ghcr.io/agoraio-extensions/agent-infra/agent-runtime-pi@sha256:${"b".repeat(64)}`,
				verificationRef: "fixture:verified",
			},
		],
	};
	const result = renderAckChart(values);
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /environment approval allowlist/);
});

for (const [key, limit] of [["extraImages", 25]] as const) {
	test(`ImageCache ${key} supports the retained production set and rejects overflow`, () => {
		const entries = Array.from(
			{ length: limit + 1 },
			(_, index) =>
				`registry.example.test/retained@sha256:${index.toString(16).padStart(64, "0")}`,
		);
		const values = {
			agentVersion: "1.0.0",
			skillHub: { enabled: true, scannerImage: image },
		};
		const selected = entries.slice(0, limit);
		const caches = render({
			...values,
			imageCaches: { enabled: true, [key]: selected },
		}).filter((resource) => resource.kind === "ImageCache");
		assert.deepEqual(
			caches.map((cache) => ({
				name: cache.metadata.name,
				images: cache.spec.images,
			})),
			selected.map((entry) => {
				const hash = createHash("sha256").update(entry).digest("hex");
				return {
					name: `agent-infra-cache-${hash.slice(0, 20)}`,
					images: [entry],
				};
			}),
		);
		const overflow = renderAckChart({
			...values,
			imageCaches: { enabled: true, [key]: entries },
		});
		assert.notEqual(overflow.status, 0);
		assert.match(overflow.stderr, new RegExp(`imageCaches[./]${key}`));
		assert.match(overflow.stderr, /maxItems/);
	});
}

test("ImageCache groups render every retained group without a chart count limit", () => {
	const groups = Array.from({ length: 110 }, (_, index) => {
		const reference = `registry.example.test/retained@sha256:${index.toString(16).padStart(64, "0")}`;
		return index < 94
			? [reference, image]
			: [
					reference,
					image,
					image.replace("/image@", "/scanner@"),
					image.replace("/image@", "/runtime-host@"),
				];
	});
	const caches = render({
		agentVersion: "1.0.0",
		skillHub: { enabled: true, scannerImage: image },
		imageCaches: { enabled: true, groups },
	}).filter((resource) => resource.kind === "ImageCache");
	assert.deepEqual(
		caches.map((cache) => ({
			name: cache.metadata.name,
			images: cache.spec.images,
		})),
		groups.map((images) => {
			const hash = createHash("sha256").update(images.join(",")).digest("hex");
			return { name: `agent-infra-cache-${hash.slice(0, 20)}`, images };
		}),
	);
});

test("retained ImageCache groups preserve the old Worker group across an upgrade", () => {
	const template = image;
	const oldWorker = image.replace("/image@", "/old-worker@");
	const newWorker = image.replace("/image@", "/new-worker@");
	const oldGroup = [template, oldWorker];
	const caches = (worker: string, retainedGroups: string[][]) =>
		render({
			agentVersion: "1.0.0",
			skillHub: { enabled: true, scannerImage: image },
			imageCaches: {
				enabled: true,
				groups: [[template, worker]],
				retainedGroups,
			},
		}).filter((resource) => resource.kind === "ImageCache");
	const existing = caches(oldWorker, []);
	assert.equal(existing.length, 1);
	assert.deepEqual(caches(oldWorker, [oldGroup]), existing);
	const upgraded = caches(newWorker, [oldGroup]);
	assert.equal(upgraded.length, 2);
	assert.deepEqual(
		upgraded.find((cache) => cache.metadata.name === existing[0].metadata.name),
		existing[0],
	);
	assert(upgraded.some((cache) => cache.spec.images[1] === newWorker));
});

test("explicit ImageCache groups have a separate finite budget and require immutable distinct images", () => {
	const groups = Array.from({ length: 21 }, (_, index) => [
		image,
		image.replace("/image@", `/worker-${index}@`),
	]);
	const result = (retainedGroups: string[][]) =>
		renderAckChart({
			imageCaches: { enabled: true, retainedGroups },
		});
	const boundary = result(groups.slice(0, 20));
	assert.equal(boundary.status, 0, boundary.stderr);
	assert.equal(boundary.stdout.match(/^kind: ImageCache$/gm)?.length, 20);
	for (const invalid of [
		groups,
		[[image]],
		[[image, ...groups.slice(0, 4).map((group) => group[1])]],
		[[image, image]],
		[[image, "registry.example.test/worker:latest"]],
	]) {
		const rejected = result(invalid);
		assert.notEqual(rejected.status, 0);
		assert.match(rejected.stderr, /retainedGroups/);
	}
});

test("production Helm can inspect all automatic bindings and render the selected historical prewarm subset", () => {
	const worker = image.replace("/image@", "/worker@");
	const historical = image.replace("/image@", "/historical@");
	const values = {
		agentVersion: "1.0.0",
		images: { worker },
		skillHub: { enabled: true, scannerImage: image },
		imageCaches: {
			enabled: true,
			images: [image],
			groups: [
				[image, worker],
				[historical, worker],
			],
		},
	};
	const discovery = renderAckChart({
		...values,
		imageCaches: {
			...values.imageCaches,
			productionPrewarm: { inspect: true },
		},
	});
	assert.equal(discovery.status, 0, discovery.stderr);
	const fingerprint = discovery.stdout.match(
		/^# agent-infra-image-cache-inputs: (.+)$/mu,
	)?.[1];
	assert(fingerprint);
	assert.equal(JSON.parse(fingerprint).inputs.groups.length, 2);
	const caches = render({
		...values,
		imageCaches: {
			...values.imageCaches,
			productionPrewarm: {
				sha256: JSON.parse(fingerprint).sha256,
				historical: {},
			},
		},
	}).filter((resource) => resource.kind === "ImageCache");
	assert.deepEqual(
		caches.map((cache) => cache.spec.images),
		[[image], [image, worker]],
	);
});
