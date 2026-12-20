import assert from "node:assert/strict";
import {
	createPrivateKey,
	createPublicKey,
	X509Certificate,
} from "node:crypto";
import fs, {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
	databaseInitialization,
	previewDatabaseInitializationScript,
} from "../deploy/ack/database-initialization.ts";
import { generateInstallationMaterial } from "../deploy/ack/installation-material.ts";
import { validateSecretEncryptionKeySetV1 } from "../packages/contracts/src/workload/secret.ts";

const uid = "11111111-1111-4111-8111-111111111111";
const env = "fixture-p1";
const namespace = "fixture-namespace";
const keyVersion = "fixture-v2";

function fixture(t, environment = env) {
	const deploymentRoot = realpathSync(
		mkdtempSync(join(tmpdir(), "installation-material-")),
	);
	t.after(() => rmSync(deploymentRoot, { recursive: true, force: true }));
	return {
		dir: join(deploymentRoot, ".secrets", environment, "material"),
		input: {
			deploymentRoot,
			environment,
			namespace,
			keyVersion,
			installation: { kind: "first-install" },
		},
	};
}
const read = (directory, name) => readFileSync(join(directory, name), "utf8");
const publicDer = (key) =>
	createPublicKey(key).export({ format: "der", type: "spki" });
const snapshot = (directory) =>
	new Map(readdirSync(directory).map((name) => [name, read(directory, name)]));

test("generates compatible first-install material and keeps its exact bytes on retry", (t) => {
	const { input, dir } = fixture(t);
	const result = generateInstallationMaterial(input);
	const first = snapshot(dir);
	assert.deepEqual(Object.keys(result).sort(), [
		"created",
		"environment",
		"kept",
		"namespace",
	]);
	assert.equal(result.environment, env);
	assert.equal(result.namespace, namespace);
	assert.equal(result.created.length, 25);
	assert.equal(result.kept.length, 0);
	for (const name of first.keys())
		assert.equal(lstatSync(join(dir, name)).mode & 0o777, 0o600);
	assert.equal(lstatSync(dir).mode & 0o777, 0o700);
	const installation = JSON.parse(first.get("installation.json"));
	assert.equal(installation.namespace, namespace);
	assert.equal(installation.environment, env);
	assert.match(installation.installationId, /^[a-f0-9-]{36}$/u);
	assert.equal(
		first.get("postgres-initialization.sql"),
		databaseInitialization({
			installationId: installation.installationId,
			namespace,
			adminRole: "agent_infra_admin",
			platformUrl: first.get("platform-database-url"),
			directoryUrl: first.get("directory-database-url"),
			directoryMigrationUrl: first.get("directory-migration-database-url"),
		}).sql,
	);
	const wrapping = validateSecretEncryptionKeySetV1(
		JSON.parse(first.get("encryption-public.json")),
	);
	assert.equal(wrapping.activeWrappingKeyVersion, keyVersion);
	assert.equal(
		wrapping.keys[0].publicKeySpkiDerBase64,
		publicDer(first.get("worker-keyring.pem")).toString("base64"),
	);
	for (const name of ["runtime-grant", "file-signing", "skill-signer"])
		assert.deepEqual(
			publicDer(first.get(`${name}.pem`)),
			publicDer(first.get(`${name}-public.pem`)),
		);
	const ca = new X509Certificate(first.get("directory-ca.crt"));
	const tls = new X509Certificate(first.get("directory-tls.crt"));
	assert.ok(ca.ca && !tls.ca && tls.verify(ca.publicKey));
	assert.ok(
		tls.checkPrivateKey(createPrivateKey(first.get("directory-tls.key"))),
	);
	for (const name of ["agent-infra-directory", "enterprise-directory-sync"])
		assert.equal(
			tls.checkHost(`${name}.${namespace}.svc.cluster.local`),
			`${name}.${namespace}.svc.cluster.local`,
		);
	assert.deepEqual(JSON.parse(first.get("object-storage-credentials.json")), {
		accessKeyId: first.get("object-storage-access-key-id"),
		secretAccessKey: first.get("object-storage-secret-access-key"),
	});
	assert.deepEqual(generateInstallationMaterial(input).created, []);
	assert.deepEqual(snapshot(dir), first);
});

test("a first-install retry derives missing public companions from the same private material", (t) => {
	const { input, dir } = fixture(t);
	generateInstallationMaterial(input);
	const first = snapshot(dir);
	const missing = [
		"encryption-public.pem",
		"encryption-public.json",
		"runtime-grant-public.pem",
		"file-signing-public.pem",
		"skill-signer-public.pem",
	];
	for (const name of missing) rmSync(join(dir, name));
	assert.deepEqual(
		new Set(generateInstallationMaterial(input).created),
		new Set(missing),
	);
	assert.deepEqual(snapshot(dir), first);
	rmSync(join(dir, "runtime-grant.pem"));
	const remaining = snapshot(dir);
	assert.throws(() => generateInstallationMaterial(input), {
		message: "INSTALLATION_MATERIAL_CONFLICT",
	});
	assert.deepEqual(snapshot(dir), remaining);
});

test("an existing same-UID generated installation retains its bytes and refuses missing private material", (t) => {
	const { input, dir } = fixture(t);
	generateInstallationMaterial(input);
	const marker = JSON.parse(read(dir, "installation.json"));
	writeFileSync(
		join(dir, "installation.json"),
		`${JSON.stringify({ ...marker, namespaceUid: uid })}\n`,
	);
	const installed = {
		...input,
		installation: {
			kind: "restored",
			uid,
			installationId: marker.installationId,
		},
	};
	const before = snapshot(dir);
	assert.deepEqual(generateInstallationMaterial(installed).created, []);
	assert.deepEqual(snapshot(dir), before);
	assert.throws(() => generateInstallationMaterial(input), {
		message: "INSTALLATION_MATERIAL_IDENTITY_INVALID",
	});
	rmSync(join(dir, "api-proxy-token"));
	const missing = snapshot(dir);
	assert.throws(() => generateInstallationMaterial(installed), {
		message: "INSTALLATION_MATERIAL_RESTORE_INCOMPLETE",
	});
	assert.deepEqual(snapshot(dir), missing);
});

test("unsafe directories and a foreign link cannot create or replace installation files", (t) => {
	const { input, dir } = fixture(t);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o755);
	assert.throws(() => generateInstallationMaterial(input), {
		message: "INSTALLATION_MATERIAL_PATH_INVALID",
	});
	chmodSync(dir, 0o700);
	const foreign = join(input.deploymentRoot, "foreign");
	writeFileSync(foreign, "synthetic outside");
	symlinkSync(foreign, join(dir, "service-token"));
	assert.throws(() => generateInstallationMaterial(input), {
		message: "INSTALLATION_MATERIAL_PATH_INVALID",
	});
	assert.deepEqual(readdirSync(dir), ["service-token"]);
	assert.equal(readFileSync(foreign, "utf8"), "synthetic outside");
	rmSync(join(dir, "service-token"));
	rmSync(dir, { recursive: true });
	symlinkSync(dirname(foreign), dir);
	assert.throws(() => generateInstallationMaterial(input), {
		message: "INSTALLATION_MATERIAL_PATH_INVALID",
	});
});

test("keeps a projected relay file and the existing guarded database script byte for byte", (t) => {
	const { input, dir } = fixture(t);
	generateInstallationMaterial(input);
	const installation = JSON.parse(read(dir, "installation.json"));
	const sql = previewDatabaseInitializationScript(
		read(dir, "postgres-initialization.sql"),
		installation.installationId,
		"agent_infra_admin",
	);
	writeFileSync(join(dir, "postgres-initialization.sql"), sql);
	writeFileSync(join(dir, "relay-key"), "synthetic externally managed input", {
		mode: 0o600,
	});
	const first = snapshot(dir);
	assert.deepEqual(generateInstallationMaterial(input).created, []);
	assert.deepEqual(snapshot(dir), first);
	writeFileSync(
		join(dir, "postgres-initialization.sql"),
		"SYNTHETIC_INVALID_SQL",
	);
	const conflict = snapshot(dir);
	assert.throws(() => generateInstallationMaterial(input), {
		message: "INSTALLATION_MATERIAL_CONFLICT",
	});
	assert.deepEqual(snapshot(dir), conflict);
});

test("a descriptor or certificate from another generated installation cannot be combined", (t) => {
	const first = fixture(t, "p1");
	const second = fixture(t, "p2");
	generateInstallationMaterial(first.input);
	generateInstallationMaterial(second.input);
	const original = snapshot(first.dir);
	writeFileSync(
		join(first.dir, "encryption-public.json"),
		read(second.dir, "encryption-public.json"),
	);
	assert.throws(() => generateInstallationMaterial(first.input), {
		message: "INSTALLATION_MATERIAL_CONFLICT",
	});
	writeFileSync(
		join(first.dir, "encryption-public.json"),
		original.get("encryption-public.json"),
	);
	writeFileSync(
		join(first.dir, "directory-tls.crt"),
		read(second.dir, "directory-tls.crt"),
	);
	assert.throws(() => generateInstallationMaterial(first.input), {
		message: "INSTALLATION_MATERIAL_CONFLICT",
	});
	assert.equal(
		read(first.dir, "directory-tls.key"),
		original.get("directory-tls.key"),
	);
});

test("resumes first-install signing with the same directory keys and reconstructs projected storage parts", (t) => {
	const { input, dir } = fixture(t);
	generateInstallationMaterial(input);
	const first = snapshot(dir);
	for (const name of [
		"directory-tls.crt",
		"object-storage-access-key-id",
		"object-storage-secret-access-key",
	])
		rmSync(join(dir, name));
	const result = generateInstallationMaterial(input);
	assert.deepEqual(
		new Set(result.created),
		new Set([
			"directory-tls.crt",
			"object-storage-access-key-id",
			"object-storage-secret-access-key",
		]),
	);
	const certificate = new X509Certificate(read(dir, "directory-tls.crt"));
	assert.ok(
		certificate.checkPrivateKey(
			createPrivateKey(first.get("directory-tls.key")),
		),
	);
	assert.ok(
		certificate.verify(
			new X509Certificate(first.get("directory-ca.crt")).publicKey,
		),
	);
	for (const [name, bytes] of first)
		if (name !== "directory-tls.crt")
			assert.equal(read(dir, name) === bytes, true);
});

test("OpenSSL failure emits a fixed error and leaves no published files or staging", (t) => {
	const { input, dir } = fixture(t);
	const bin = join(input.deploymentRoot, "bin");
	mkdirSync(bin, { mode: 0o700 });
	writeFileSync(
		join(bin, "openssl"),
		"#!/bin/sh\nprintf 'SYNTHETIC_PRIVATE_STDERR' >&2\nexit 1\n",
		{ mode: 0o700 },
	);
	const saved = process.env.PATH;
	t.after(() => {
		process.env.PATH = saved;
	});
	process.env.PATH = `${bin}:${saved}`;
	assert.throws(() => generateInstallationMaterial(input), {
		message: "INSTALLATION_MATERIAL_GENERATION_FAILED",
	});
	assert.deepEqual(readdirSync(dir), []);
	assert.deepEqual(readdirSync(dirname(dir)), ["material"]);
});

test("foreign identity, conflicting version, and a markerless partial installation fail before filling anything", (t) => {
	const { input, dir } = fixture(t);
	generateInstallationMaterial(input);
	const initial = snapshot(dir);
	for (const target of [
		{ ...input, namespace: "foreign" },
		{ ...input, installation: { kind: "first-install", installationId: uid } },
		{ ...input, keyVersion: "foreign" },
	]) {
		assert.throws(
			() => generateInstallationMaterial(target),
			/INSTALLATION_MATERIAL_(?:CONFLICT|IDENTITY_INVALID)/u,
		);
		assert.deepEqual(snapshot(dir), initial);
	}
	rmSync(join(dir, "installation.json"));
	const unbound = snapshot(dir);
	assert.throws(() => generateInstallationMaterial(input), {
		message: "INSTALLATION_MATERIAL_IDENTITY_INVALID",
	});
	assert.deepEqual(snapshot(dir), unbound);
});

test("an interrupted publish leaves complete files that a retry keeps", (t) => {
	const { input, dir } = fixture(t);
	generateInstallationMaterial(input);
	rmSync(join(dir, "api-proxy-token"));
	rmSync(join(dir, "service-token"));
	const link = fs.linkSync;
	try {
		fs.linkSync = (source, target) => {
			if (target === join(dir, "service-token"))
				throw new Error("SYNTHETIC_PUBLISH_ERROR");
			return link(source, target);
		};
		syncBuiltinESMExports();
		assert.throws(() => generateInstallationMaterial(input), {
			message: "INSTALLATION_MATERIAL_GENERATION_FAILED",
		});
	} finally {
		fs.linkSync = link;
		syncBuiltinESMExports();
	}
	assert.deepEqual(readdirSync(dirname(dir)), ["material"]);
	const published = read(dir, "api-proxy-token");
	assert.match(published, /^[A-Za-z0-9_-]{43}$/u);
	assert.deepEqual(generateInstallationMaterial(input).created, [
		"service-token",
	]);
	assert.equal(read(dir, "api-proxy-token"), published);
});
