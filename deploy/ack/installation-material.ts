import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, X509Certificate } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { validateSecretEncryptionKeySetV1 } from "../../packages/contracts/src/workload/secret.ts";
import { databaseInitialization, previewDatabaseInitializationScript } from "./database-initialization.ts";
import { privateBytesSync } from "./private-input.ts";

const invalid = "INSTALLATION_MATERIAL_TARGET_INVALID";
const pathInvalid = "INSTALLATION_MATERIAL_PATH_INVALID";
const identityInvalid = "INSTALLATION_MATERIAL_IDENTITY_INVALID";
const conflict = "INSTALLATION_MATERIAL_CONFLICT";
const incomplete = "INSTALLATION_MATERIAL_RESTORE_INCOMPLETE";
const generationFailed = "INSTALLATION_MATERIAL_GENERATION_FAILED";
const codes = new Set([invalid, pathInvalid, identityInvalid, conflict, incomplete, generationFailed]);
const marker = "installation.json";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const databaseFiles = [
	["platform-database-url", "agent_infra_platform", "agent_infra_platform"],
	["directory-database-url", "agent_infra_directory", "agent_infra_directory"],
	["directory-migration-database-url", "agent_infra_directory_migration", "agent_infra_directory"],
] as const;
const tokenFiles = ["api-proxy-token", "service-token", "directory-read-token"];
const pairs = [
	["worker-keyring.pem", "encryption-public.pem", "rsa"],
	["runtime-grant.pem", "runtime-grant-public.pem", "ed25519"],
	["file-signing.pem", "file-signing-public.pem", "ed25519"],
	["skill-signer.pem", "skill-signer-public.pem", "ed25519"],
] as const;
const sqlFile = "postgres-initialization.sql";
const descriptorFile = "encryption-public.json";
const storageFiles = ["object-storage-access-key-id", "object-storage-secret-access-key", "object-storage-credentials.json"] as const;
const certificateFiles = ["directory-ca.key", "directory-ca.crt", "directory-tls.key", "directory-tls.crt"] as const;
const files = [
	marker, ...databaseFiles.map(([name]) => name), "postgres-admin-password", sqlFile, ...tokenFiles,
	...pairs[0].slice(0, 2), descriptorFile, ...pairs[1].slice(0, 2), ...storageFiles,
	...pairs.slice(2).flatMap(([secret, publicKey]) => [secret, publicKey]), ...certificateFiles,
];
type Installation =
	| { kind: "first-install"; installationId?: string }
	| { kind: "restored"; installationId: string; uid: string };
type Input = { deploymentRoot: string; environment: string; namespace: string; keyVersion?: string; installation: Installation };
type Entry = NonNullable<ReturnType<typeof stat>>;
type Material = Map<string, Buffer>;
const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const same = (a: Entry | undefined, b: Entry) => a?.dev === b.dev && a.ino === b.ino;
const owned = (entry: Entry) => entry.uid === BigInt(process.getuid?.() ?? -1) && (entry.mode & 0o077n) === 0n;
const json = (bytes: Buffer) => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
const jsonBytes = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + "\n");
const token = () => randomBytes(32).toString("base64url");
const adminRole = "agent_infra_admin";

function directory(path: string, create: boolean, privateDirectory = true): Entry {
	try {
		if (!stat(path) && create) {
			try { mkdirSync(path, { mode: 0o700 }); }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
		}
		const entry = stat(path);
		assert(entry && entry.isDirectory() && (!privateDirectory || owned(entry)) && realpathSync(path) === path);
		return entry;
	} catch { throw new Error(pathInvalid); }
}

function snapshot(path: string) {
	try {
		const before = stat(path);
		if (!before) return;
		assert(before.isFile() && before.nlink === 1n && owned(before));
		const bytes = privateBytesSync(path);
		const after = stat(path);
		assert(after && same(after, before) && after.ctimeNs === before.ctimeNs && after.nlink === 1n);
		return { before, bytes };
	} catch { throw new Error(pathInvalid); }
}

function resolveIdentity(previous: Material, installation: Installation, environment: string, namespace: string) {
	const bytes = previous.get(marker);
	if (!bytes) {
		assert(installation.kind === "first-install" && previous.size === 0, identityInvalid);
		return { schemaVersion: 1, environment, namespace, installationId: installation.installationId ?? randomUUID(),
			createdAt: new Date().toISOString() };
	}
	try {
		const value = json(bytes);
		assert(value.schemaVersion === 1 && value.environment === environment && value.namespace === namespace &&
			typeof value.installationId === "string" && uuid.test(value.installationId) &&
			typeof value.createdAt === "string" && Number.isFinite(Date.parse(value.createdAt)) &&
			(installation.installationId === undefined || value.installationId === installation.installationId) &&
			(installation.kind === "restored" ? value.namespaceUid === installation.uid : value.namespaceUid === undefined));
		return value as { installationId: string };
	} catch { throw new Error(identityInvalid); }
}

function databaseMaterial(material: Material, installationId: string, namespace: string) {
	const host = "agent-infra-postgres." + namespace + ".svc.cluster.local";
	for (const [name, role, database] of databaseFiles) {
		if (!material.has(name)) {
			assert(!material.has(sqlFile), conflict);
			material.set(name, Buffer.from("postgresql://" + role + ":" + token().slice(0, 32) + "@" + host + ":5432/" + database));
		}
	}
	const text = (name: string) => material.get(name)!.toString("utf8");
	if (!material.has("postgres-admin-password")) material.set("postgres-admin-password", Buffer.from(token().slice(0, 32)));
	assert(/^[\x21-\x7e]{16,256}$/u.test(text("postgres-admin-password")), conflict);
	const { sql } = databaseInitialization({ installationId, namespace, adminRole,
		platformUrl: text("platform-database-url"), directoryUrl: text("directory-database-url"),
		directoryMigrationUrl: text("directory-migration-database-url") });
	if (material.has(sqlFile))
		assert([sql, previewDatabaseInitializationScript(sql, installationId, adminRole)].includes(text(sqlFile)), conflict);
	else material.set(sqlFile, Buffer.from(sql));
}

function newPrivateKey(kind: "rsa" | "ed25519") {
	const { privateKey } = kind === "rsa"
		? generateKeyPairSync("rsa", { modulusLength: 3072 })
		: generateKeyPairSync("ed25519");
	return Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" }));
}

function signingMaterial(material: Material, keyVersion: string) {
	for (const [privateName, publicName, kind] of pairs) {
		if (!material.has(privateName)) {
			assert(!material.has(publicName) && !(kind === "rsa" && material.has(descriptorFile)), conflict);
			material.set(privateName, newPrivateKey(kind));
		}
		const key = createPrivateKey(material.get(privateName)!);
		assert(key.asymmetricKeyType === kind, conflict);
		const publicKey = createPublicKey(key);
		const der = publicKey.export({ format: "der", type: "spki" });
		const previous = material.get(publicName);
		if (previous) assert(createPublicKey(previous).export({ format: "der", type: "spki" }).equals(der), conflict);
		else material.set(publicName, Buffer.from(publicKey.export({ format: "pem", type: "spki" })));
		if (kind !== "rsa") continue;

		const descriptor = material.get(descriptorFile);
		const publicKeySpkiDerBase64 = der.toString("base64");
		if (descriptor) {
			const existing = validateSecretEncryptionKeySetV1(json(descriptor));
			assert(existing.activeWrappingKeyVersion === keyVersion && existing.keys.some(row =>
				row.status === "active" && row.publicKeySpkiDerBase64 === publicKeySpkiDerBase64), conflict);
		} else {
			const value = { schemaVersion: 1, activeWrappingKeyVersion: keyVersion, keys: [{
				schemaVersion: 1, keyVersion, wrappingAlgorithmVersion: "rsa-oaep-sha256:v1",
				publicKeySpkiDerBase64, publicKeyFingerprint: createHash("sha256").update(der).digest("hex"),
				rsaModulusBits: key.asymmetricKeyDetails?.modulusLength, status: "active",
			}] };
			validateSecretEncryptionKeySetV1(value);
			material.set(descriptorFile, jsonBytes(value));
		}
	}
}

function storageMaterial(material: Material) {
	const [access, secret, credentials] = storageFiles;
	const existing = material.get(credentials);
	const supplied = existing && json(existing);
	const accessKeyId = material.get(access)?.toString("utf8") ?? (existing ? supplied?.accessKeyId : "ai" + randomBytes(9).toString("hex"));
	const secretAccessKey = material.get(secret)?.toString("utf8") ?? (existing ? supplied?.secretAccessKey : randomBytes(20).toString("hex"));
	assert(typeof accessKeyId === "string" && /^[A-Za-z0-9_-]{3,128}$/u.test(accessKeyId) &&
		typeof secretAccessKey === "string" && /^[\x21-\x7e]{8,128}$/u.test(secretAccessKey), conflict);
	const values = { accessKeyId, secretAccessKey };
	if (existing) assert(isDeepStrictEqual(supplied, values), conflict);
	else material.set(credentials, Buffer.from(JSON.stringify(values) + "\n"));
	if (!material.has(access)) material.set(access, Buffer.from(accessKeyId));
	if (!material.has(secret)) material.set(secret, Buffer.from(secretAccessKey));
}

function directoryMaterial(material: Material, namespace: string, scratch: () => string) {
	const [caKey, caCert, tlsKey, tlsCert] = certificateFiles;
	const cn = "agent-infra-directory-ca-" + namespace;
	const names = ["agent-infra-directory", "enterprise-directory-sync"].flatMap(name =>
		[name, name + "." + namespace, name + "." + namespace + ".svc", name + "." + namespace + ".svc.cluster.local"]);
	if (certificateFiles.some(name => !material.has(name))) {
		assert(!material.has(caCert) || material.has(caKey), conflict);
		assert(!material.has(tlsCert) || (material.has(tlsKey) && material.has(caCert)), conflict);
		const cwd = scratch();
		const save = (name: string, value: string | Buffer) => writeFileSync(join(cwd, name), value, { mode: 0o600, flag: "wx" });
		const openssl = (...args: string[]) => execFileSync("openssl", args,
			{ cwd, timeout: 30_000, stdio: ["ignore", "ignore", "pipe"] });
		for (const name of [caKey, tlsKey]) {
			if (!material.has(name)) material.set(name, newPrivateKey("rsa"));
			save(name, material.get(name)!);
		}
		if (!material.has(caCert)) {
			save("ca.cnf", [
				"[req]", "distinguished_name = dn", "x509_extensions = v3_ca", "prompt = no", "[dn]", "CN = " + cn,
				"[v3_ca]", "basicConstraints = critical,CA:TRUE", "keyUsage = critical,keyCertSign,cRLSign",
				"subjectKeyIdentifier = hash", "authorityKeyIdentifier = keyid:always", "",
			].join("\n"));
			save(caCert, "");
			openssl("req", "-x509", "-new", "-key", caKey, "-days", "825", "-sha256", "-out", caCert, "-config", "ca.cnf");
			material.set(caCert, readFileSync(join(cwd, caCert)));
		} else save(caCert, material.get(caCert)!);
		if (!material.has(tlsCert)) {
			save("tls.ext", [
				"basicConstraints=critical,CA:FALSE", "keyUsage=critical,digitalSignature,keyEncipherment",
				"extendedKeyUsage=serverAuth", "subjectKeyIdentifier=hash", "authorityKeyIdentifier=keyid,issuer",
				"subjectAltName=" + names.map(name => "DNS:" + name).join(","), "",
			].join("\n"));
			save("tls.csr", "");
			save(tlsCert, "");
			openssl("req", "-new", "-key", tlsKey, "-out", "tls.csr", "-subj", "/CN=enterprise-directory-sync");
			openssl("x509", "-req", "-in", "tls.csr", "-CA", caCert, "-CAkey", caKey, "-set_serial", "0x01" + randomBytes(19).toString("hex"),
				"-days", "397", "-sha256", "-extfile", "tls.ext", "-out", tlsCert);
			material.set(tlsCert, readFileSync(join(cwd, tlsCert)));
		}
	}
	const ca = new X509Certificate(material.get(caCert)!);
	const tls = new X509Certificate(material.get(tlsCert)!);
	assert(ca.ca && ca.subject === "CN=" + cn && ca.verify(ca.publicKey) && ca.checkPrivateKey(createPrivateKey(material.get(caKey)!)) &&
		!tls.ca && tls.subject === "CN=enterprise-directory-sync" && tls.checkIssued(ca) && tls.verify(ca.publicKey) &&
		tls.checkPrivateKey(createPrivateKey(material.get(tlsKey)!)) && tls.keyUsage?.includes("1.3.6.1.5.5.7.3.1") &&
		isDeepStrictEqual(tls.subjectAltName?.split(", ").sort(), names.map(name => "DNS:" + name).sort()), conflict);
}

/** Generate only the materials owned by the selected first-install step. For a restored generated install, verify only. */
export function generateInstallationMaterial({ deploymentRoot, environment, namespace, keyVersion = "key-v1", installation }: Input) {
	assert(typeof deploymentRoot === "string" && isAbsolute(deploymentRoot) && !/[\r\n\0]/u.test(deploymentRoot) &&
		typeof environment === "string" && /^[a-z][a-z0-9-]{0,30}$/u.test(environment) &&
		typeof namespace === "string" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(namespace) &&
		typeof keyVersion === "string" && /^[A-Za-z0-9._-]+$/u.test(keyVersion) &&
		(installation?.kind === "first-install" ? installation.installationId === undefined || uuid.test(installation.installationId)
			: installation?.kind === "restored" && uuid.test(installation.installationId) && uuid.test(installation.uid)), invalid);
	const first = installation.kind === "first-install";
	directory(deploymentRoot, false, false);
	const secrets = join(deploymentRoot, ".secrets");
	const lane = join(secrets, environment);
	const root = join(lane, "material");
	const paths = [secrets, lane, root].map(path => ({ path, entry: directory(path, first) }));
	const confirmPaths = () => {
		for (const { path, entry } of paths) assert(same(directory(path, false), entry), pathInvalid);
	};

	let staging: { path: string; entry: Entry } | undefined;
	let failure: Error | undefined;
	const scratch = () => {
		if (!staging) {
			confirmPaths();
			const path = mkdtempSync(join(lane, ".installation-material-"));
			staging = { path, entry: directory(path, false) };
		}
		assert(same(directory(staging.path, false), staging.entry), pathInvalid);
		return staging.path;
	};

	try {
		const previous = new Map<string, NonNullable<ReturnType<typeof snapshot>>>();
		for (const name of readdirSync(root)) {
			const path = join(root, name);
			if (!files.includes(name)) {
				const entry = stat(path);
				assert(entry?.isFile() && entry.nlink === 1n, pathInvalid);
				continue;
			}
			const found = snapshot(path);
			assert(found, pathInvalid);
			previous.set(name, found);
		}
		const material: Material = new Map([...previous].map(([name, { bytes }]) => [name, bytes]));
		const identity = resolveIdentity(material, installation, environment, namespace);
		if (!first) assert(files.every(name => material.has(name)), incomplete);
		if (!material.has(marker)) material.set(marker, jsonBytes(identity));
		try {
			databaseMaterial(material, identity.installationId, namespace);
			for (const name of tokenFiles) {
				if (!material.has(name)) material.set(name, Buffer.from(token()));
				assert(/^[A-Za-z0-9_-]{32,256}$/u.test(material.get(name)!.toString("utf8")), conflict);
			}
			signingMaterial(material, keyVersion);
			storageMaterial(material);
		} catch { throw new Error(conflict); }
		directoryMaterial(material, namespace, scratch);

		const kept = files.filter(name => previous.has(name));
		const created = files.filter(name => !previous.has(name));
		const confirmOriginals = () => {
			confirmPaths();
			for (const [name, { before, bytes }] of previous) {
				const observed = snapshot(join(root, name));
				assert(observed && same(observed.before, before) && observed.before.ctimeNs === before.ctimeNs &&
					observed.bytes.equals(bytes), conflict);
			}
		};
		if (created.length) {
			const pending = join(scratch(), "pending");
			mkdirSync(pending, { mode: 0o700 });
			for (const name of created) writeFileSync(join(pending, name), material.get(name)!, { mode: 0o600, flag: "wx" });
			confirmOriginals();
			for (const name of created) {
				confirmPaths();
				const staged = join(pending, name);
				const expected = snapshot(staged);
				assert(expected && expected.bytes.equals(material.get(name)!), pathInvalid);
				const destination = join(root, name);
				linkSync(staged, destination);
				unlinkSync(staged);
				const published = snapshot(destination);
				assert(published && same(published.before, expected.before) && published.bytes.equals(expected.bytes), pathInvalid);
			}
		}
		confirmOriginals();
		return { environment, namespace, created, kept };
	} catch (error) {
		const code = error instanceof Error ? error.message : "";
		failure = new Error(codes.has(code) ? code : generationFailed);
		throw failure;
	} finally {
		if (staging) {
			const { path, entry } = staging;
			try {
				assert(same(directory(path, false), entry), pathInvalid);
				rmSync(path, { recursive: true, force: false });
			} catch {
				const cleanup = new Error("INSTALLATION_MATERIAL_STAGING_CLEANUP_FAILED");
				if (failure) failure.cause = cleanup;
				else throw cleanup;
			}
		}
	}
}
