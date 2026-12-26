import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	validatePreviewCapacity,
	verifyPreviewMaterialProjection,
	verifyPreviewSlotMaterial,
} from "../deploy/ack/preview-material.ts";
import { verifyPreviewPullImages } from "../deploy/ack/preview-registry-pull.ts";

const capacity = {
	schemaVersion: 1,
	resourceProfileRef: "fixture",
	storageSize: "2Gi",
	storageClassName: "preview-storage",
	resources: {
		requests: { cpu: "500m", memory: "1Gi" },
		limits: { cpu: "1", memory: "2Gi" },
	},
	modelEgress: [{ port: 443, destination: { ip: "192.0.2.1" } }],
	dnsEgress: [
		{ namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
	],
};
const approved = { approvedRelayOrigin: "https://relay.example.test" };

test("preview validation requires bounded capacity and egress for the selected relay", () => {
	assert.doesNotThrow(() => validatePreviewCapacity(capacity, approved));
	for (const input of [
		{ ...capacity, modelEgress: [{ ...capacity.modelEgress[0], port: 80 }] },
		{
			...capacity,
			modelEgress: [
				{ ...capacity.modelEgress[0], destination: { ip: "0.0.0.0/0" } },
			],
		},
		{ ...capacity, dnsEgress: [{ namespace: "kube-system", podLabels: {} }] },
		{ ...capacity, storageClassName: "../p1" },
		{
			...capacity,
			resources: { ...capacity.resources, limits: { cpu: "2", memory: "2Gi" } },
		},
	]) {
		assert.throws(
			() => validatePreviewCapacity(input, approved),
			/PREVIEW_SLOT_CAPACITY_INVALID/,
		);
	}
	assert.throws(
		() =>
			validatePreviewCapacity(capacity, {
				approvedRelayOrigin: "http://relay.example.test",
			}),
		/PREVIEW_SLOT_CAPACITY_INVALID/,
	);
});

test("p2 Helm material projection binds identity Secrets and Connection callback to its own origin", async (t) => {
	const work = mkdtempSync(join(tmpdir(), "preview-material-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const host = "p2.example.test";
	const origin = "https://" + host;
	const namespace = "agent-infra-preview-p2";
	const chart = fileURLToPath(new URL("../deploy/ack/chart/", import.meta.url));
	const write = (path, value) => {
		const file = join(work, path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			typeof value === "string" ? value : JSON.stringify(value),
			{ mode: 0o600 },
		);
	};
	write("environments/p2/lane.json", {
		environment: "p2",
		namespace,
		release: "agent-infra",
		cluster: { kubeSystemUid: "fixture-cluster" },
		productionHosts: ["prod.example.test"],
	});
	write("environments/p2/certificate.json", {
		publicOrigin: origin,
		ingress: { host, tlsSecret: "test-tls" },
	});
	const name = "fixture-secret";
	const directoryRuntime = "selected-directory-runtime";
	const field = (key) => ({ name, key });
	const tls = { name, certKey: "tls.crt", keyKey: "tls.key" };
	const keys = [
		"password",
		"01-roles.sql",
		"url",
		"token",
		"public.pem",
		"runtime-grant.pem",
		"service-token",
		"keyring.pem",
		"read-token",
		"ca.crt",
		"tls.crt",
		"tls.key",
		"corp-secret",
		"access",
		"secret",
		"oidc",
		"callback",
	];
	const directoryKeys = {
		"read-token": "material/directory-token",
		"tls.crt": "material/fixture",
		"tls.key": "material/fixture",
		"corp-secret": "material/fixture",
	};
	let initializationKeys;
	const writeSecrets = () =>
		write(".secrets/p2/secrets.json", {
			items: {
				[name]: {
					keys: Object.fromEntries(
						keys.map((key) => [key, "material/fixture"]),
					),
				},
				[directoryRuntime]: { keys: directoryKeys },
				...(initializationKeys
					? { "postgres-init": { keys: initializationKeys } }
					: {}),
			},
		});
	writeSecrets();
	write(".secrets/p2/material/directory-token", "d".repeat(40));
	write(".secrets/p2/material/fixture", "fixture-not-a-secret");
	write("values-generic-chart-p2.yaml", {});
	const file = "values-p2.yaml";
	const values = {
		chartSecrets: { enabled: true },
		configuration: { enabled: true },
		wecom: { enabled: true },
		directory: { sourceModule: "" },
		files: { enabled: false },
		ingress: { enabled: true, className: "approved-p2-nginx" },
		platformWeb: { loginMode: "oidc" },
		platformApi: {
			oidcClientSecretRef: field("oidc"),
			connectionCallbackAuthSecretRef: field("callback"),
			connectionSystemAccess: {
				enabled: false,
				oauthCallbackUrl: origin + "/api/connection-installations/callback",
			},
		},
		connectionManualInstallation: {
			enabled: false,
			hostCaSecretRef: field("ca.crt"),
			workerCaSecretRef: field("ca.crt"),
			readbackTlsSecretRef: tls,
			hostTlsSecretRef: tls,
			keyringSecretRef: field("keyring.pem"),
		},
		postgres: { adminSecret: name, initializationSecret: name },
		skillHub: {
			objectStorage: {
				secretName: name,
				accessKeyKey: "access",
				secretKeyKey: "secret",
			},
		},
		secrets: Object.fromEntries(
			[
				"database",
				"directoryDatabase",
				"directoryMigrationDatabase",
				"apiProxyToken",
				"encryptionPublicKey",
				"workerRuntimeAuth",
				"workerKeyring",
				"workerDirectoryRead",
				"workerCa",
				"directoryCa",
				"directoryRuntime",
			].map((key) => [key, name]),
		),
	};
	values.secrets.directoryRuntime = directoryRuntime;
	const slot = { id: "p2", laneRoot: work, kubeconfig: join(work, "unused") };
	const render = () =>
		verifyPreviewMaterialProjection(slot, chart, work, (args) =>
			execFileSync("helm", args, {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			}),
		);
	write(file, values);
	assert.equal((await render()).ingressClassName, "approved-p2-nginx");
	delete values.ingress.className;
	write(file, values);
	await assert.rejects(render, /PREVIEW_SLOT_CONFIGURATION_NOT_READY/);
	values.ingress.className = "approved-p2-nginx";
	write(file, values);
	write("environments/p2/deploy-materials.json", {
		files: { "material/postgres-initialization.sql": "role-passwords" },
	});
	write("environments/p2/postgres-initialization.json", {
		adminRole: "different_role",
	});
	await assert.rejects(render, /PREVIEW_SLOT_CONFIGURATION_NOT_READY/);
	write("environments/p2/postgres-initialization.json", {
		adminRole: "agent_infra",
	});
	assert.equal((await render()).ingressClassName, "approved-p2-nginx");
	const databaseTarget = "material/postgres-initialization.sql";
	write(".secrets/p2/" + databaseTarget, "fixture-generated-script");
	values.postgres.enabled = true;
	values.postgres.initializationSecret = "postgres-init";
	write(file, values);
	initializationKeys = { "01-roles.sql": "material/fixture" };
	writeSecrets();
	await assert.rejects(render, /PREVIEW_SLOT_CONFIGURATION_NOT_READY/);
	initializationKeys["01-roles.sql"] = databaseTarget;
	initializationKeys["02-extra.sh"] = "material/fixture";
	writeSecrets();
	await assert.rejects(render, /PREVIEW_SLOT_CONFIGURATION_NOT_READY/);
	delete initializationKeys["02-extra.sh"];
	writeSecrets();
	write("environments/p2/deploy-materials.json", {
		files: { [databaseTarget]: "text" },
	});
	await assert.rejects(render, /PREVIEW_SLOT_CONFIGURATION_NOT_READY/);
	write("environments/p2/deploy-materials.json", {
		files: { [databaseTarget]: "role-passwords" },
	});
	assert.equal((await render()).postgresInitializationSecret, "postgres-init");
	values.postgres.enabled = false;
	values.postgres.initializationSecret = name;
	write(file, values);
	values.platformApi.connectionSystemAccess.oauthCallbackUrl =
		"https://p1.example.test/api/connection-installations/callback";
	write(file, values);
	await assert.rejects(render, /PREVIEW_SLOT_CONFIGURATION_NOT_READY/);
	values.wecom.enabled = false;
	values.platformApi.connectionSystemAccess = { enabled: false };
	delete values.platformApi.connectionCallbackAuthSecretRef;
	values.connectionManualInstallation = { enabled: false };
	write(file, values);
	await assert.doesNotReject(render);
	for (const key of ["access", "secret"]) keys.splice(keys.indexOf(key), 1);
	writeSecrets();
	await assert.doesNotReject(render);
	values.skillHub.enabled = true;
	write(file, values);
	await assert.rejects(render, /PREVIEW_SLOT_CONFIGURATION_NOT_READY/);
	keys.push("access", "secret");
	writeSecrets();
	await assert.rejects(render, /PREVIEW_SLOT_CONFIGURATION_NOT_READY/);
	for (const suffix of ["", "-public"])
		write(
			`.secrets/p2/material/skill-signer${suffix}.pem`,
			"fixture-key-material",
		);
	await assert.doesNotReject(render);
	for (const suffix of ["", "-public"])
		rmSync(join(work, `.secrets/p2/material/skill-signer${suffix}.pem`));
	values.skillHub.enabled = false;
	values.skillHub.objectStorage.enabled = true;
	values.files.enabled = true;
	values.files.configurationFile = "/app/deployment/file-deployment.json";
	write(file, values);
	await assert.rejects(render, /PREVIEW_SLOT_CONFIGURATION_NOT_READY/);
	write(".secrets/p2/config/api/file-deployment.json", {
		signing: {
			privateKeyFile: "/app/deployment/file-signing-private.pem",
			publicKeys: [],
		},
		runtime: { publicKeys: [] },
		storage: {},
		services: [],
	});
	await assert.rejects(render, /PREVIEW_SLOT_CONFIGURATION_NOT_READY/);
	write(
		".secrets/p2/config/api/file-signing-private.pem",
		"fixture-file-signer",
	);
	await assert.doesNotReject(render);
	keys.splice(keys.indexOf("secret"), 1);
	writeSecrets();
	await assert.rejects(render, /PREVIEW_SLOT_CONFIGURATION_NOT_READY/);
	values.skillHub.objectStorage.enabled = false;
	values.files.enabled = false;
	write(file, values);
	for (const [role, path] of [
		["worker", "browser-conformance-candidate.json"],
		["api", "browser-conformance-candidate.json"],
		["worker", "browser-deployment-release.json"],
	]) {
		values.configuration[role] = { [path]: "e30=" };
		write(file, values);
		await assert.rejects(render, /PREVIEW_SLOT_CONFIGURATION_NOT_READY/);
		delete values.configuration[role];
	}
	values.secrets.directoryRuntime = "another-directory-runtime";
	write(file, values);
	await assert.rejects(render, /PREVIEW_SLOT_CONFIGURATION_NOT_READY/);
	values.secrets.directoryRuntime = directoryRuntime;
	write(file, values);
	delete directoryKeys["read-token"];
	directoryKeys["other-token"] = "material/directory-token";
	writeSecrets();
	await assert.rejects(render, /PREVIEW_SLOT_CONFIGURATION_NOT_READY/);
	directoryKeys["read-token"] = "config/api/unavailable-directory-token";
	writeSecrets();
	await assert.rejects(render, /PREVIEW_SLOT_CONFIGURATION_NOT_READY/);
	directoryKeys["read-token"] = "material/directory-token";
	writeSecrets();
	await assert.doesNotReject(render);
	values.platformApi.connectionSystemAccess = {
		enabled: true,
		oauthCallbackUrl: `${origin}/api/connection-installations/callback`,
	};
	write(file, values);
	await assert.rejects(render, /PREVIEW_SLOT_CONFIGURATION_NOT_READY/);
	values.platformApi.connectionCallbackAuthSecretRef = field("callback");
	write(file, values);
	await assert.doesNotReject(render);
	values.connectionManualInstallation = { enabled: true };
	write(file, values);
	await assert.rejects(render, /PREVIEW_SLOT_CONFIGURATION_NOT_READY/);
	values.connectionManualInstallation = { enabled: false };
	values.platformApi.connectionSystemAccess = { enabled: false };
	write(file, values);
	keys.splice(keys.indexOf("keyring.pem"), 1);
	writeSecrets();
	await assert.rejects(render, /PREVIEW_SLOT_CONFIGURATION_NOT_READY/);
});

async function checkInstallMaterials(t, { same, stage = "install" }) {
	const { candidateReleaseManifests } = await import(
		"./support/preview-candidate-archive.mjs"
	);
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "p3-install-materials-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const write = (path, value) => {
		const file = join(root, path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			typeof value === "string" ? value : JSON.stringify(value),
			{ mode: 0o600 },
		);
	};
	const slot = { id: "p3", laneRoot: root, kubeconfig: "unused" };
	const base = ".secrets/p3";
	const namespace = "agent-infra-preview-p3";
	const host = "registry.example.test";
	const node = "material/pull.json";
	const app = "material/app.json";
	const installationId = "ccccc333-1111-4222-8333-444444444444";
	const binding = { namespace, environment: "p3" };
	write("environments/p3/lane.json", {
		...binding,
		release: "agent-infra",
		cluster: { kubeSystemUid: "fixture" },
		images: {
			pullPrefix: `${host}/team`,
			releasePullPrefix: `${host}/team/preview/p3`,
			pullSecret: "node-reader",
			retainedTemplateReleases: [],
		},
		standardTemplateRegistry: {
			credentialsSecretRef: { name: "app-reader", key: "app.json" },
			repositories: ["team/agent-runtime-codex"],
			authentication: {
				realm: `https://${host}/service/token`,
				service: "fixture",
			},
		},
	});
	write("environments/p3/template-preflight.json", approved);
	write("environments/p3/deploy-materials.json", {
		schemaVersion: 1,
		slot: "p3",
		namespace,
		installationId,
		version: "dddd4444-1111-4222-8333-444444444444",
		files: { [node]: "json", [app]: "json" },
	});
	write(`${base}/material/installation.json`, {
		...binding,
		schemaVersion: 1,
		installationId,
	});
	write(`${base}/secrets.json`, {
		items: {
			"app-reader": { type: "Opaque", keys: { "app.json": app } },
			"node-reader": {
				type: "kubernetes.io/dockerconfigjson",
				keys: { ".dockerconfigjson": node },
			},
		},
	});
	const payload = (auth) => ({ auths: { [host]: { auth } } });
	write(`${base}/${node}`, payload("synthetic-only"));
	write(`${base}/${app}`, payload(same ? "synthetic-only" : "synthetic-app"));
	write(`${base}/config/worker/session-capacity.json`, capacity);
	for (const role of ["api", "worker"])
		write(`${base}/config/${role}/oidc.json`, {
			corporationId: "fixture",
			directorySource: "enterprise-tools",
			issuer: "https://oidc.example.test",
			clientId: "fixture",
		});
	for (const name of [
		"encryption-public.json",
		"runtime-grant-public.pem",
		"relay-key",
	])
		write(`${base}/material/${name}`, "a".repeat(40));

	const sha = "a".repeat(40);
	const digest = `sha256:${"1".repeat(64)}`;
	const release = {
		source: {
			repository: "AgoraIO-Extensions/agent-infra",
			previewSlot: "p3",
			sha,
		},
		manifests: candidateReleaseManifests(sha, {
			codex: digest,
			claude: digest,
			opencode: digest,
			pi: digest,
		}),
	};
	const reads = { node: 0, app: 0 };
	const requests = [];
	const stop = async (url, init) => {
		requests.push({
			challenge: url === `https://${host}/v2/`,
			method: init.method ?? "GET",
			authorized: new Headers(init.headers).has("authorization"),
		});
		throw new Error("stop at first request");
	};
	const open = fsPromises.open;
	fsPromises.open = (path, ...args) => {
		if (path === join(root, base, node)) reads.node++;
		if (path === join(root, base, app)) reads.app++;
		return open(path, ...args);
	};
	syncBuiltinESMExports();
	try {
		await verifyPreviewSlotMaterial(slot, false, stage);
		await verifyPreviewPullImages(slot, release, undefined, stop);
	} catch (error) {
		assert.equal(error.message.includes("synthetic-"), false);
		return { reason: error.message, reads, requests };
	} finally {
		fsPromises.open = open;
		syncBuiltinESMExports();
	}
	assert.fail("expected a material refusal or the first request");
}

test("p3 install rejects identical registry bytes before the first image request", async (t) => {
	assert.deepEqual(await checkInstallMaterials(t, { same: true }), {
		reason: "PREVIEW_SLOT_CONFIGURATION_NOT_READY",
		reads: { node: 1, app: 1 },
		requests: [],
	});
});

for (const [stage, same] of [
	["install", false],
	["ordinary", true],
]) {
	test(`p3 ${stage} reaches only the stubbed challenge with ${same ? "identical" : "distinct"} registry bytes`, async (t) => {
		assert.deepEqual(await checkInstallMaterials(t, { same, stage }), {
			reason: "PREVIEW_RELEASE_IMAGES_UNAVAILABLE",
			reads: { node: 2, app: 1 },
			requests: [{ challenge: true, method: "GET", authorized: false }],
		});
	});
}

test("Web-only slot keeps OIDC and verifies the configured userid factory independently of messaging", async (t) => {
	const work = realpathSync(
		mkdtempSync(join(tmpdir(), "preview-web-material-")),
	);
	t.after(() => rmSync(work, { recursive: true, force: true }));
	function write(relative, data) {
		const file = join(work, relative);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			typeof data === "string" ? data : JSON.stringify(data),
			{ mode: 0o600 },
		);
	}
	const base = ".secrets/p2";
	const namespace = "agent-infra-preview-p2";
	write("environments/p2/lane.json", {
		environment: "p2",
		namespace,
		release: "agent-infra",
		cluster: { kubeSystemUid: "synthetic" },
	});
	write("environments/p2/template-preflight.json", approved);
	write(`${base}/material/installation.json`, {
		schemaVersion: 1,
		environment: "p2",
		namespace,
		installationId: "aaaa1111-2222-3333-4444-aaaa22223333",
	});
	write(`${base}/secrets.json`, { items: {} });
	write(`${base}/config/worker/session-capacity.json`, capacity);
	for (const role of ["api", "worker"]) {
		write(`${base}/config/${role}/oidc.json`, {
			corporationId: "synthetic-corp",
			directorySource: "enterprise-tools",
			issuer: "https://oidc.example.test",
			clientId: "synthetic",
		});
		write(
			`${base}/config/${role}/configuration.mjs`,
			"export const setting = 'no sender converter'\n",
		);
	}
	for (const name of [
		"encryption-public.json",
		"runtime-grant-public.pem",
		"object-storage-credentials.json",
		"file-signing.pem",
		"file-signing-public.pem",
		"skill-signer.pem",
		"skill-signer-public.pem",
		"relay-key",
	])
		write(`${base}/material/${name}`, "a".repeat(40));
	const slot = { id: "p2", laneRoot: work, kubeconfig: "unused" };
	await assert.doesNotReject(() => verifyPreviewSlotMaterial(slot, false));
	await assert.rejects(
		() => verifyPreviewSlotMaterial(slot, true),
		/PREVIEW_SLOT_CONFIGURATION_NOT_READY/,
	);
	write(
		`${base}/config/worker/configuration.mjs`,
		'export const converter = read("wecom-userid-app.json");',
	);
	await assert.rejects(
		() => verifyPreviewSlotMaterial(slot, false),
		/PREVIEW_SLOT_CONFIGURATION_NOT_READY/,
	);
	write(`${base}/config/worker/wecom-userid-app.json`, {
		corpId: "synthetic-corp",
		corpSecret: "synthetic",
	});
	await assert.doesNotReject(() => verifyPreviewSlotMaterial(slot, false));
	write(`${base}/config/api/oidc.json`, {
		issuer: "https://oidc.example.test",
		clientId: "synthetic",
	});
	await assert.rejects(
		() => verifyPreviewSlotMaterial(slot, false),
		/PREVIEW_SLOT_CONFIGURATION_NOT_READY/,
	);
});
