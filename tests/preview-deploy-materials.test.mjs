import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { parseAllDocuments } from "yaml";
import {
	configurationArchiveBytes,
	encodePreviewConfigurationPackage,
	initialRegistryKey,
	previewConfigurationArchivePath,
	previewConfigurationBindingKey,
	previewConfigurationMarker,
	previewConfigurationPackageBinding,
	previewConfigurationPackageKey,
	previewConfigurationSourceName,
} from "../deploy/ack/preview-configuration-package.ts";
import {
	approvedPreviewConfig,
	projectPreviewDeployMaterials,
	provisionPreviewDeployMaterials,
	readInitialTrialMaterial,
} from "../deploy/ack/preview-deploy-materials.ts";
import { packInputs } from "../deploy/ack/preview-deployment-inputs.ts";
import {
	createPreviewOrdinaryDiff,
	ordinaryPackageSnapshot,
	previewOrdinaryDiffDeadline,
	previewOrdinaryDiffPath,
} from "../deploy/ack/preview-ordinary-diff.ts";
import { p3Application } from "../deploy/ack/preview-p3-sequence.ts";
import { previewDeploymentPrincipal } from "../deploy/ack/preview-slot-writer.ts";
import { mockMeasurementCheckout } from "./support/p3-reviewed-scope.mjs";

const repository = "AgoraIO-Extensions/agent-infra";
const privateCommit = "b".repeat(40);
const installationId = "aaaa1111-2222-3333-4444-aaaa22223333";
const version = "cccc1111-2222-3333-4444-cccc22223333";
const uid = "bbbb1111-2222-3333-4444-bbbb22223333";
const invalid = /PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE/;
const control = "agent-infra-preview-control";
const canary = "synthetic-secret-not-for-output";
const encode = (value) =>
	Buffer.from(
		typeof value === "string" ? value : JSON.stringify(value),
	).toString("base64");

function fixture(t, id = "p2") {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "preview-deploy-material-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const namespace = `agent-infra-preview-${id}`;
	const name = `${id}-deploy-material-source`;
	const put = (file, value) => {
		const path = join(root, file);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
	};
	const base = `.secrets/${id}`;
	const descriptorPath = `environments/${id}/deploy-materials.json`;
	const identity = {
		schemaVersion: 1,
		environment: id,
		namespace,
		installationId,
	};
	const descriptor = {
		schemaVersion: 1,
		slot: id,
		namespace,
		installationId,
		version,
		files: {
			"material/relay-key": "text",
			"material/oidc-client-secret": "text",
		},
	};
	const data = {
		"material/relay-key": encode(canary),
		"material/oidc-client-secret": encode("synthetic-oidc-secret"),
	};
	const { files, ...binding } = descriptor;
	const configSha256 = createHash("sha256")
		.update(
			JSON.stringify({
				files: Object.entries(files).sort(),
				keys: [
					JSON.stringify(["oidc", "secret", "material/oidc-client-secret"]),
				],
			}),
		)
		.digest("hex");
	Object.assign(binding, { configSha256, clusterUid: "cluster-fixture" });
	const secret = {
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		metadata: {
			name,
			namespace: control,
			uid: "secret-uid",
			resourceVersion: "10",
			annotations: {
				"agent-infra.agora.io/preview-deploy-material-source": id,
			},
		},
		data: {
			"binding.json": encode(binding),
			"material.json": encode(data),
		},
	};
	const calls = [];
	let current = secret;
	const rbac = new Map();
	const kube = (args, input) => {
		calls.push(args);
		if (
			args[0] === "get" &&
			args[1] === "namespace" &&
			args[2] === "kube-system"
		)
			return "cluster-fixture";
		if (args[0] === "get" && args[1] === "namespace" && args[2] === namespace)
			return uid;
		if (args[0] === "get" && ["role", "rolebinding"].includes(args[1])) {
			assert.deepEqual(args.slice(2, 5), [name + "-reader", "-n", control]);
			return rbac.has(args[1]) ? JSON.stringify(rbac.get(args[1])) : "";
		}
		if (args[0] === "get") {
			assert.deepEqual(args.slice(0, 5), [
				"get",
				"secret",
				name,
				"-n",
				control,
			]);
			return current ? JSON.stringify(current) : "";
		}
		assert.ok(["create", "replace"].includes(args[0]));
		const written = JSON.parse(input);
		assert.equal(written.metadata.namespace, control);
		if (["Role", "RoleBinding"].includes(written.kind)) {
			assert.equal(args[0], "create");
			assert.equal(written.metadata.name, name + "-reader");
			rbac.set(written.kind.toLowerCase(), written);
			return "written";
		}
		assert.equal(written.metadata.name, name);
		if (args[0] === "replace")
			assert.equal(
				written.metadata.resourceVersion,
				current.metadata.resourceVersion,
			);
		current = {
			...written,
			metadata: {
				...written.metadata,
				uid: "secret-uid",
				resourceVersion: "11",
			},
		};
		return "written";
	};
	put(`environments/${id}/lane.json`, {
		environment: id,
		namespace,
		release: "agent-infra",
		cluster: { kubeSystemUid: "cluster-fixture" },
	});
	put(`${base}/material/installation.json`, identity);
	put(`${base}/secrets.json`, {
		items: { oidc: { keys: { secret: "material/oidc-client-secret" } } },
	});
	if (id !== "p1") put(descriptorPath, descriptor);
	put("event.json", { inputs: { command: "deploy", slot: id } });
	const env = {
		GITHUB_REPOSITORY: repository,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/deploy-preview.yml@refs/heads/main`,
		GITHUB_EVENT_PATH: join(root, "event.json"),
		GITHUB_RUN_ID: "505",
		GITHUB_RUN_ATTEMPT: "1",
		PREVIEW_PRIVATE_SHA: privateCommit,
	};
	const slot = { id, laneRoot: root, kubeconfig: "synthetic-config" };
	return {
		slot,
		root,
		put,
		descriptorPath,
		descriptor,
		binding,
		secret,
		data,
		calls,
		env,
		kube,
		rbac,
		clear: () => {
			current = undefined;
		},
		project: (source = kube) =>
			projectPreviewDeployMaterials(slot, env, source),
		provision: (input = data) =>
			provisionPreviewDeployMaterials(slot, privateCommit, input, kube),
	};
}

for (const id of ["p2", "p5"])
	test(`${id} projects only named non-Git material and rejects a changed source`, async (t) => {
		const f = fixture(t, id);
		const assertCurrent = await f.project();
		const file = join(f.root, `.secrets/${id}/material/relay-key`);
		assert.equal(readFileSync(file, "utf8"), canary);
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.doesNotThrow(assertCurrent);
		f.secret.metadata.resourceVersion = "11";
		assert.throws(assertCurrent, invalid);
	});

test("rejects foreign scope, untrusted caller, stale binding, unselected paths and diagnostic leaks", async (t) => {
	for (const change of [
		{ slot: "p3" },
		{ namespace: "agent-infra" },
		{ namespaceUid: uid },
		{ installationId: version },
		{ version: uid },
		{ configSha256: "a".repeat(64) },
		{ clusterUid: "another-cluster" },
	]) {
		const f = fixture(t);
		f.secret.data["binding.json"] = encode({
			...f.binding,
			...change,
		});
		await assert.rejects(f.project(), invalid);
	}
	const auth = fixture(t);
	auth.env.GITHUB_REF_PROTECTED = "false";
	await assert.rejects(auth.project(), invalid);
	assert.deepEqual(auth.calls, []);
	const path = fixture(t);
	path.secret.data["material.json"] = encode({
		...path.data,
		"config/api/configuration.mjs": encode("untrusted code"),
	});
	await assert.rejects(path.project(), invalid);
	const git = fixture(t);
	git.put(".secrets/p2/material/relay-key", "owned by Git");
	await assert.rejects(git.project(), invalid);
	const denied = fixture(t);
	await assert.rejects(
		denied.project(() => {
			throw Error(canary);
		}),
		{ message: "PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE" },
	);
});

test("p1 legacy material skips the new Secret; approved provisioning creates or CAS replaces only its own source", async (t) => {
	const p1 = fixture(t, "p1");
	assert.equal(await p1.project(), undefined);
	assert.deepEqual(p1.calls, []);
	const p2 = fixture(t);
	p2.clear();
	await p2.provision();
	assert.equal(p2.calls.filter((args) => args[0] === "create").length, 3);
	assert.deepEqual(p2.rbac.get("role").rules, [
		{
			apiGroups: [""],
			resources: ["secrets"],
			resourceNames: ["p2-deploy-material-source"],
			verbs: ["get"],
		},
	]);
	assert.deepEqual(p2.rbac.get("rolebinding").subjects, [
		{
			apiGroup: "rbac.authorization.k8s.io",
			kind: "User",
			name: "github:repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:preview",
		},
	]);
	await p2.provision();
	assert.equal(
		p2.calls.filter((args) => ["create", "replace"].includes(args[0])).length,
		3,
	);
	await assert.rejects(
		p2.provision({ ...p2.data, "material/relay-key": encode("changed") }),
		invalid,
	);
	await assert.rejects(
		p2.provision({ ...p2.data, "material/foreign": encode("changed") }),
		invalid,
	);
	p2.put(p2.descriptorPath, { ...p2.descriptor, version: uid });
	await p2.provision({ ...p2.data, "material/relay-key": encode("rotated") });
	assert.equal(p2.calls.filter((args) => args[0] === "replace").length, 1);
	p2.rbac.get("role").rules[0].resourceNames = ["p1-input-source"];
	await assert.rejects(p2.provision(), invalid);
	assert.equal(p2.calls.filter((args) => args[0] === "replace").length, 1);
});

function installedSupply(t, ordinary) {
	const f = fixture(t, "p3");
	const { namespace } = f.descriptor;
	const lane = "environments/p3/lane.json";
	const manifest = ".secrets/p3/secrets.json";
	const identity = ".secrets/p3/material/installation.json";
	const selector = "environments/p3/operator/paseo-stdio-candidate.json";
	const pin = { namespaceUid: uid };
	const binding = { ...f.binding, ...pin };
	f.secret.data["binding.json"] = encode(binding);
	f.put(identity, {
		schemaVersion: 1,
		environment: "p3",
		namespace,
		installationId,
		...pin,
	});
	f.put(f.descriptorPath, { ...f.descriptor, ...pin });
	const original = {
		schemaVersion: 1,
		slot: "p3",
		namespace,
		installationId,
		...pin,
		version,
		sourceSha: privateCommit,
		files: {
			"values-p3.yaml": encode("old"),
			"values-generic-chart-p3.yaml": encode("generic"),
			...Object.fromEntries(
				[lane, manifest, identity, f.descriptorPath].map((path) => [
					path,
					readFileSync(join(f.root, path)).toString("base64"),
				]),
			),
		},
	};
	const source = {
		uid: "dddd1111-2222-3333-4444-dddd22223333",
		resourceVersion: "20",
	};
	const next = structuredClone(original);
	next.version = "ffff1111-2222-3333-4444-ffff22223333";
	if (ordinary) {
		next.files["values-p3.yaml"] = encode("changed");
		next.files[previewOrdinaryDiffPath] = encode(
			createPreviewOrdinaryDiff({
				before: original,
				after: next,
				previousApply: {
					run: 421,
					attempt: 1,
					creator: { run: 420, attempt: 1 },
					source,
					snapshot: ordinaryPackageSnapshot(original, 1),
				},
				purpose: "synthetic",
				startsAt: previewOrdinaryDiffDeadline - 120_000,
				expiresAt: previewOrdinaryDiffDeadline - 1,
			}),
		);
	} else {
		next.files[selector] = encode({
			target: {
				slot: "p3",
				templateId: "codex",
				provider: "codex",
				...pin,
				installationId,
				clusterUid: f.binding.clusterUid,
			},
			scope: {
				source: p3Application,
				namespace,
				userIds: ["fixture"],
				validUntil: previewOrdinaryDiffDeadline - 1,
			},
		});
	}
	const config = {
		...f.secret,
		metadata: {
			name: previewConfigurationSourceName,
			namespace: control,
			uid: source.uid,
			resourceVersion: "21",
			annotations: { [previewConfigurationMarker]: installationId },
		},
		data: {},
	};
	const kube = (args, body) => {
		if (args[0] === "get" && args[2] === previewConfigurationSourceName) {
			f.calls.push(args);
			return JSON.stringify(config);
		}
		const result = f.kube(args, body);
		if (args[1] === "secret" && f.lostReader) f.rbac.delete("role");
		return result;
	};
	const submit = () => {
		const bytes = encodePreviewConfigurationPackage(next);
		writeFileSync(
			join(f.root, previewConfigurationArchivePath),
			configurationArchiveBytes(next, bytes),
			{ mode: 0o600 },
		);
		config.data[previewConfigurationPackageKey] = bytes.toString("base64");
		config.data[previewConfigurationBindingKey] = encode(
			previewConfigurationPackageBinding(next, bytes),
		);
		const approved = approvedPreviewConfig(
			"p3",
			f.root,
			privateCommit,
			false,
			kube,
		);
		return provisionPreviewDeployMaterials(
			f.slot,
			privateCommit,
			f.data,
			kube,
			approved,
		);
	};
	const { name, annotations } = f.secret.metadata;
	const apiGroup = "rbac.authorization.k8s.io";
	const reader = {
		apiVersion: apiGroup + "/v1",
		metadata: { name: name + "-reader", namespace: control, annotations },
	};
	f.rbac.set("role", {
		...reader,
		kind: "Role",
		rules: [
			{
				apiGroups: [""],
				resources: ["secrets"],
				resourceNames: [name],
				verbs: ["get"],
			},
		],
	});
	f.rbac.set("rolebinding", {
		...reader,
		kind: "RoleBinding",
		roleRef: { apiGroup, kind: "Role", name: reader.metadata.name },
		subjects: [{ apiGroup, kind: "User", name: previewDeploymentPrincipal }],
	});
	const writes = () => f.calls.filter(([op]) => op !== "get").map(([op]) => op);
	const denied = async (supply = submit) => {
		f.calls.length = 0;
		await assert.rejects(supply(), invalid);
		assert.deepEqual(writes(), []);
	};
	return Object.assign(f, {
		submit,
		binding,
		config,
		source,
		next,
		writes,
		denied,
	});
}

for (const ordinary of [false, true]) {
	const stage = ordinary ? "ordinary" : "direct Codex";
	test(`installed supply: ${stage} compares an unchanged registration without a write`, async (t) => {
		const f = installedSupply(t, ordinary);
		await f.submit();
		assert.deepEqual(f.writes(), []);
		assert.deepEqual(
			f.calls.map(([, resource]) => resource),
			[
				"secret",
				"namespace",
				"namespace",
				"role",
				"rolebinding",
				"secret",
				"role",
				"role",
				"rolebinding",
				"rolebinding",
			],
		);
		f.secret.data["material.json"] = encode({
			...f.data,
			"material/relay-key": encode("other"),
		});
		await f.denied();
	});
	test(`installed supply: ${stage} cannot recreate a missing material source`, async (t) => {
		const f = installedSupply(t, ordinary);
		f.clear();
		await f.denied();
		assert.equal(f.calls.length, 6);
	});
	test(`installed supply: ${stage} never restores a missing or withdrawn reader`, async (t) => {
		for (const late of [false, true]) {
			const f = installedSupply(t, ordinary);
			if (late) f.lostReader = true;
			else f.rbac.delete("rolebinding");
			await f.denied();
			assert.equal(f.calls.length, late ? 7 : 5);
		}
	});
	test(`installed supply: ${stage} preserves the version and all original source links`, async (t) => {
		mockMeasurementCheckout(t);
		const f = installedSupply(t, ordinary);
		const encoded = encode({ operation: "1".repeat(64) });
		const initialRegistry = { source: f.source, encoded };
		for (const delta of [
			{ version: installationId },
			{ clusterUid: "other" },
			{ namespaceUid: installationId },
			{ configSha256: "0".repeat(64) },
			{ initialRegistry },
			{ initialRegistry, version: installationId },
		]) {
			f.secret.data["binding.json"] = encode({ ...f.binding, ...delta });
			await f.denied();
		}
		f.config.data[initialRegistryKey] = encoded;
		await f.denied();
		assert.equal(f.calls.length, 3);
		f.secret.data["binding.json"] = encode(f.binding);
		await f.denied();
		delete f.config.data[initialRegistryKey];
		f.next.files[".secrets/p3/evidence.json"] = encode({});
		await f.denied();
		assert.equal(f.calls.length, 3);
	});
}

test("installed supply: an unregistered local copy cannot recreate the installed source", async (t) => {
	const f = installedSupply(t, false);
	f.clear();
	await f.denied(f.provision);
	assert.deepEqual(f.calls, []);
});

test("installed supply: removing proposal fields cannot erase an earlier transfer", async (t) => {
	const f = installedSupply(t, false);
	delete f.next.files["environments/p3/operator/paseo-stdio-candidate.json"];
	f.secret.data["binding.json"] = encode({
		...f.binding,
		version: installationId,
		initialRegistry: { source: f.source, encoded: encode({}) },
	});
	await f.denied();
});

test("installed supply: a package without either proposal still cannot recreate a lost registration", async (t) => {
	const f = installedSupply(t, false);
	delete f.next.files["environments/p3/operator/paseo-stdio-candidate.json"];
	await f.submit();
	assert.deepEqual(f.writes(), []);
	f.clear();
	await f.denied();
});

test("the publisher archives the approved mapping and rejects any declared material present in Git", (t) => {
	const root = mkdtempSync(join(tmpdir(), "preview-deploy-input-git-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	function git(...args) {
		return execFileSync("git", ["-C", root, ...args], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	}
	function stage(path, contents) {
		const file = join(root, "agent-infra", path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, contents);
		git("add", file);
	}
	function commit(message) {
		git(
			"-c",
			"user.name=Test",
			"-c",
			"user.email=preview@example.test",
			"commit",
			"-qm",
			message,
		);
		return git("rev-parse", "HEAD");
	}
	git("init", "-q");
	for (const path of [
		"values-p2.yaml",
		"values-generic-chart-p2.yaml",
		"environments/p2/lane.json",
		".secrets/p2/secrets.json",
	])
		stage(path, "{}");
	stage(
		"environments/p2/deploy-materials.json",
		JSON.stringify({ files: { "material/relay-key": "text" } }),
	);
	const packed = JSON.parse(
		gunzipSync(
			packInputs(root, commit("approved configuration"), "p2"),
		).toString(),
	);
	assert.ok(packed["environments/p2/deploy-materials.json"]);
	assert.equal(packed[".secrets/p2/material/relay-key"], undefined);
	stage(".secrets/p2/material/relay-key", canary);
	const contaminated = commit("synthetic conflicting material");
	assert.throws(() => packInputs(root, contaminated, "p2"), {
		message: "PREVIEW_DEPLOY_INPUT_INVALID",
	});
});

const postgresInput = "environments/p2/postgres-initialization.json";
const postgresTarget = "material/postgres-initialization.sql";
const postgresProfile = {
	adminRole: "bootstrap",
	platform: { role: "slot_login", database: "slot_platform" },
	directoryMigration: {
		role: "slot_directory_migrate",
		database: "slot_directory",
	},
	directoryRuntime: {
		role: "slot_directory_runtime",
		database: "slot_directory",
	},
};
const postgresPasswords = (password) => ({
	PLATFORM: password,
	DIRECTORY_MIGRATION: "synthetic-directory-migration",
	DIRECTORY_RUNTIME: "synthetic-directory-runtime",
});

function definePostgres(f, profile = postgresProfile) {
	f.put(f.descriptorPath, {
		...f.descriptor,
		files: { ...f.descriptor.files, [postgresTarget]: "role-passwords" },
	});
	f.put(".secrets/p2/secrets.json", {
		items: {
			oidc: { keys: { secret: "material/oidc-client-secret" } },
			init: { keys: { "01-roles.sql": postgresTarget } },
		},
	});
	f.put(postgresInput, profile);
	f.clear();
}

test("Postgres role material uses the fixed SQL contract and rejects arbitrary statements", async (t) => {
	const f = fixture(t);
	const password = "synthetic-password-45678";
	const materials = (roles = postgresPasswords(password)) => ({
		...f.data,
		[postgresTarget]: encode(roles),
	});
	definePostgres(f, { ...postgresProfile, sql: "GRANT fixture" });
	await assert.rejects(f.provision(materials()), invalid);
	definePostgres(f, {
		...postgresProfile,
		platform: { ...postgresProfile.platform, role: "foreign-role" },
	});
	await assert.rejects(f.provision(materials()), invalid);
	definePostgres(f, {
		...postgresProfile,
		directoryRuntime: {
			...postgresProfile.directoryRuntime,
			database: "wrong_database",
		},
	});
	await assert.rejects(f.provision(materials()), invalid);
	definePostgres(f);
	await assert.rejects(
		f.provision(
			materials({ ...postgresPasswords(password), EXTRA: "unexpected" }),
		),
		invalid,
	);
	await assert.rejects(f.provision(materials({ PLATFORM: password })), invalid);
	await f.provision(materials());
	await f.project();
	const sql = readFileSync(join(f.root, ".secrets/p2", postgresTarget), "utf8");
	for (const value of Object.values(postgresPasswords(password)))
		assert.ok(!sql.includes(value));
	assert.match(
		sql,
		/CREATE ROLE "slot_login" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD 'SCRAM-SHA-256/,
	);
	assert.match(sql, /CREATE DATABASE "slot_platform" OWNER "slot_login";/);
	assert.match(sql, /REVOKE CREATE ON SCHEMA public FROM PUBLIC;/);
	assert.match(
		sql,
		/GRANT CONNECT ON DATABASE "slot_directory" TO "slot_directory_runtime";/,
	);
	assert.match(sql, /agent_infra_preview_bootstrap.roles/);
	assert.equal(
		(sql.match(/SET log_min_error_statement = 'panic'/g) ?? []).length,
		4,
	);
});

test("a pinned installation requires the same live UID before reading raw values", async (t) => {
	const f = fixture(t);
	f.put(f.descriptorPath, { ...f.descriptor, namespaceUid: uid });
	f.put(".secrets/p2/material/installation.json", {
		schemaVersion: 1,
		environment: "p2",
		namespace: f.descriptor.namespace,
		installationId,
		namespaceUid: uid,
	});
	f.secret.data["binding.json"] = encode({
		...f.binding,
		namespaceUid: uid,
	});
	await assert.rejects(
		f.project((args) => {
			if (args[1] === "namespace" && args[2] === f.descriptor.namespace)
				return "recreated-namespace";
			return f.kube(args);
		}),
		invalid,
	);
	assert.equal(
		f.calls.some((args) => args[1] === "secret"),
		false,
	);
	const current = await f.project();
	f.env.GITHUB_RUN_ATTEMPT = "2";
	assert.throws(current, invalid);
});

test("ordinary p3 trial rechecks the original projection without treating it as an issuance", async (t) => {
	const f = fixture(t, "p3");
	f.put(f.descriptorPath, { ...f.descriptor, namespaceUid: uid });
	f.put(".secrets/p3/material/installation.json", {
		schemaVersion: 1,
		environment: "p3",
		namespace: f.descriptor.namespace,
		installationId,
		namespaceUid: uid,
	});
	f.secret.data["binding.json"] = encode({ ...f.binding, namespaceUid: uid });
	const trial = "material/relay-key";
	const value = canary + "-isolated";
	const directory = join(f.root, ".secrets/p3");
	const path = join(directory, trial);
	f.secret.data["material.json"] = encode({
		...f.data,
		[trial]: encode(value),
	});
	const original = { ...f.secret.data };
	const check = await f.project();
	const calls = f.calls.length;
	check(path);
	assert.equal(f.calls.length, calls + 1);
	const projected = readInitialTrialMaterial(directory);
	assert.equal(projected.readKey(), value);
	assert.equal(projected.issued, undefined);
	assert.equal(projected.receiver, undefined);
	assert.throws(
		() => check(join(directory, "material/oidc-client-secret")),
		invalid,
	);
	for (const key of Object.keys(original)) {
		f.secret.data[key] = encode({});
		assert.throws(() => check(path), invalid);
		f.secret.data[key] = original[key];
	}
	writeFileSync(path, value + "-changed");
	assert.throws(() => check(path), invalid);
	writeFileSync(path, value);
	check(path);
	f.secret.metadata.resourceVersion = "11";
	assert.throws(() => check(path), invalid);
});

test("an unrelated approved private commit does not rotate selected deployment materials", async (t) => {
	const f = fixture(t);
	f.clear();
	await f.provision();
	const writes = f.calls.filter(([command]) =>
		["create", "replace"].includes(command),
	).length;
	f.env.PREVIEW_PRIVATE_SHA = "a".repeat(40);
	await f.project();
	assert.equal(
		f.calls.filter(([command]) => ["create", "replace"].includes(command))
			.length,
		writes,
	);
});

// Explicit opt-in for a temporary PostgreSQL process, matching the existing database bootstrap fixture.
// biome-ignore lint/suspicious/noUndeclaredEnvVars: Direct node --test fixture outside Turbo.
const pgBin = process.env.ACK_NATIVE_PG_BIN;
test("failed preview role initialization keeps password and verifier out of client and server logs", {
	skip: !pgBin,
	timeout: 30_000,
}, async (t) => {
	const f = fixture(t);
	const password = "synthetic-preview-role-password";
	definePostgres(f);
	await f.provision({
		...f.data,
		[postgresTarget]: encode(postgresPasswords(password)),
	});
	await f.project();
	const archive = join(f.root, ".secrets/p2", postgresTarget);
	const run = (name, args, env = {}) =>
		spawnSync(join(pgBin, name), args, {
			env: { ...process.env, ...env },
			encoding: "utf8",
			timeout: 15_000,
		});
	const directory = join(f.root, "pg");
	const log = join(f.root, "pg.log");
	const admin = "synthetic-preview-admin-password";
	const passwordFile = join(f.root, "admin-password");
	writeFileSync(passwordFile, admin + "\n", { mode: 0o600 });
	const init = run("initdb", [
		"-D",
		directory,
		"-U",
		"bootstrap",
		"--auth-local=scram-sha-256",
		"--auth-host=scram-sha-256",
		"--pwfile",
		passwordFile,
		"--no-locale",
		"--encoding=UTF8",
	]);
	assert.equal(
		init.status,
		0,
		"isolated initdb failed: " +
			init.stderr
				.replaceAll(admin, "[REDACTED]")
				.replaceAll(password, "[REDACTED]")
				.trim(),
	);
	assert.equal(
		run("pg_ctl", [
			"-D",
			directory,
			"-l",
			log,
			"-o",
			`-c listen_addresses='' -k ${f.root} -c log_statement=all`,
			"-w",
			"start",
		]).status,
		0,
	);
	try {
		assert.equal(
			run(
				"psql",
				[
					"-X",
					"-h",
					f.root,
					"-U",
					"bootstrap",
					"-d",
					"postgres",
					"-c",
					'CREATE ROLE "slot_directory_migrate";',
				],
				{ PGPASSWORD: admin },
			).status,
			0,
		);
		const failed = run(
			"psql",
			["-X", "-h", f.root, "-U", "bootstrap", "-d", "postgres", "-f", archive],
			{ PGPASSWORD: admin },
		);
		assert.equal(failed.status, 3);
		assert.match(failed.stderr, /42710/);
		assert.equal(
			run(
				"psql",
				[
					"-X",
					"-h",
					f.root,
					"-U",
					"slot_login",
					"-d",
					"postgres",
					"-c",
					"SELECT 1;",
				],
				{ PGPASSWORD: password },
			).status,
			0,
		);
		for (const output of [
			failed.stdout,
			failed.stderr,
			readFileSync(log, "utf8"),
		]) {
			assert.ok(
				!output.includes(password) && !output.includes("SCRAM-SHA-256$"),
			);
		}
	} finally {
		assert.equal(
			run("pg_ctl", ["-D", directory, "-m", "fast", "-w", "stop"]).status,
			0,
		);
	}
});

// Explicit opt-in to a locally available, immutable PostgreSQL 16 image.
// biome-ignore lint/suspicious/noUndeclaredEnvVars: Direct node --test fixture outside Turbo.
const pgImage = process.env.ACK_PREVIEW_POSTGRES16_IMAGE;
test("the PostgreSQL 16 entrypoint and rendered startup probe keep failed role initialization incomplete", {
	skip: !pgImage,
	timeout: 120_000,
}, async (t) => {
	assert.match(pgImage, /^[a-z0-9./-]+@sha256:[a-f0-9]{64}$/);
	const db = (...args) =>
		spawnSync("docker", args, { encoding: "utf8", timeout: 15_000 });
	const rendered = execFileSync(
		"helm",
		[
			"template",
			"fixture",
			"deploy/ack/chart",
			"--namespace",
			"agent-infra-preview-p2",
			"--show-only",
			"templates/postgres.yaml",
			"--set",
			"postgres.enabled=true",
			"--set",
			"postgres.initializationSecret=fixture-init",
			"--set",
			"postgres.requireRoleInitialization=true",
			"--set",
			"postgres.bootstrapInstallationId=" + installationId,
		],
		{ encoding: "utf8" },
	);
	const manifest = parseAllDocuments(rendered)
		.map((doc) => doc.toJSON())
		.find((doc) => doc.kind === "StatefulSet");
	const startupProbe =
		manifest.spec.template.spec.containers[0].startupProbe.exec.command;
	const admin = "synthetic-preview-container-admin";
	const password = "synthetic-preview-container-role";
	for (const shouldFail of [false, true]) {
		const f = fixture(t);
		definePostgres(f);
		await f.provision({
			...f.data,
			[postgresTarget]: encode(postgresPasswords(password)),
		});
		await f.project();
		const copy = join(f.root, "role-init.sql");
		writeFileSync(
			copy,
			readFileSync(join(f.root, ".secrets/p2", postgresTarget)),
			{
				mode: 0o644,
			},
		);
		const conflict = join(f.root, "role-conflict.sql");
		writeFileSync(conflict, 'CREATE ROLE "slot_directory_migrate";\n', {
			mode: 0o644,
		});
		const created = db(
			"create",
			"--pull=never",
			"--network=none",
			"-e",
			"POSTGRES_USER=bootstrap",
			"-e",
			"POSTGRES_PASSWORD=" + admin,
			pgImage,
			"-c",
			"log_statement=all",
		);
		assert.equal(created.status, 0, "isolated PostgreSQL container setup");
		const container = created.stdout.trim();
		try {
			if (shouldFail)
				assert.equal(
					db(
						"cp",
						conflict,
						container + ":/docker-entrypoint-initdb.d/00-conflict.sql",
					).status,
					0,
				);
			assert.equal(
				db("cp", copy, container + ":/docker-entrypoint-initdb.d/01-roles.sql")
					.status,
				0,
			);
			assert.equal(db("start", container).status, 0);
			const state = () =>
				db(
					"inspect",
					"--format",
					"{{.State.Status}}/{{.State.ExitCode}}",
					container,
				).stdout.trim();
			const probe = () => db("exec", container, ...startupProbe);
			const wait = async (condition) => {
				for (let tries = 0; tries < 150; tries++) {
					if (condition()) return;
					await delay(200);
				}
				assert.fail("isolated PostgreSQL did not reach the expected state");
			};
			if (shouldFail) {
				await wait(() => state() === "exited/3");
				const failure = db("logs", container);
				assert.match(failure.stderr, /42710/);
				assert.equal(db("start", container).status, 0);
			}
			const login = () =>
				db(
					"exec",
					"-e",
					"PGPASSWORD=" + password,
					container,
					"psql",
					"-XwAt",
					"-h",
					"127.0.0.1",
					"-U",
					"slot_login",
					"-d",
					"postgres",
					"-c",
					"SELECT current_user",
				);
			await wait(() => login().stdout.trim() === "slot_login");
			assert.equal(probe().status, shouldFail ? 1 : 0);
			const logs = db("logs", container);
			for (const output of [
				logs.stdout,
				logs.stderr,
				probe().stdout,
				probe().stderr,
			]) {
				assert.ok(
					!output.includes(password) &&
						!output.includes(admin) &&
						!output.includes("SCRAM-SHA-256$"),
				);
			}
		} finally {
			assert.equal(db("rm", "-fv", container).status, 0);
		}
	}
});

test("the writer projects checkpoint credentials by their configured JSON format", async (t) => {
	const f = fixture(t);
	const path = "config/api/checkpoint-identity.conf";
	f.put(".secrets/p2/config/api/file-deployment.json", {
		checkpoints: {
			credentialsFile: "/app/deployment/checkpoint-identity.conf",
		},
	});
	f.put(f.descriptorPath, {
		...f.descriptor,
		files: { ...f.descriptor.files, [path]: "json" },
	});
	f.clear();
	const credentials = {
		accessKeyId: "synthetic-checkpoint-id",
		secretAccessKey: "synthetic-checkpoint-private",
	};
	await assert.rejects(
		f.provision({ ...f.data, [path]: encode("wrong format") }),
		invalid,
	);
	await f.provision({ ...f.data, [path]: encode(credentials) });
	await f.project();
	assert.deepEqual(
		JSON.parse(readFileSync(join(f.root, ".secrets/p2", path))),
		credentials,
	);
});
