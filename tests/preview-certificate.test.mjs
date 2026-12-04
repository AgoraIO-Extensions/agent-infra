import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const program = fileURLToPath(
	new URL("../deploy/ack/preview-certificate.ts", import.meta.url),
);
const namespace = "agent-infra-preview-p1";
const control = "agent-infra-preview-control";
const host = "preview.example.test";

function fixture(t, slot = "p1") {
	const namespace = "agent-infra-preview-" + slot;
	const name = slot + "-tls";
	const backupName = slot + "-certificate-backup";
	const dir = mkdtempSync(join(tmpdir(), "preview-certificate-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(
		join(dir, "values.json"),
		JSON.stringify({
			previewCertificateBackup: {
				namespace: control,
				name: backupName,
			},
			ingress: { host, tlsSecret: name },
			certificates: [
				{
					name,
					secretName: name,
					dnsNames: [host],
					clusterIssuer: "test-issuer",
				},
			],
		}),
	);
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-days",
			"30",
			"-subj",
			"/CN=fixture",
			"-addext",
			"subjectAltName=DNS:" + host,
			"-keyout",
			join(dir, "key"),
			"-out",
			join(dir, "cert"),
		],
		{ stdio: "ignore" },
	);
	const data = {
		"tls.key": readFileSync(join(dir, "key")).toString("base64"),
		"tls.crt": readFileSync(join(dir, "cert")).toString("base64"),
	};
	const annotations = {
		"cert-manager.io/certificate-name": name,
		"cert-manager.io/issuer-name": "test-issuer",
		"cert-manager.io/issuer-kind": "ClusterIssuer",
		"cert-manager.io/issuer-group": "cert-manager.io",
	};
	const source = {
		apiVersion: "v1",
		kind: "Secret",
		type: "kubernetes.io/tls",
		data,
		metadata: {
			namespace,
			name,
			uid: "source-uid",
			resourceVersion: "12",
			annotations,
			ownerReferences: [{ uid: "old-owner" }],
		},
	};
	const backup = {
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		metadata: {
			namespace: control,
			name: backupName,
			uid: "backup-uid",
			resourceVersion: "4",
			annotations: { "agent-infra.agora.io/certificate-backup": slot },
		},
	};
	const db = join(dir, "cluster.json");
	const save = (objects) =>
		writeFileSync(db, JSON.stringify(objects), { mode: 0o600 });
	const read = () => JSON.parse(readFileSync(db, "utf8"));
	save({ [namespace]: source, [control]: backup });
	writeFileSync(
		join(dir, "kubectl"),
		`#!/usr/bin/env node
const fs=require("node:fs"); const args=process.argv.slice(2); const file=process.env.TEST_SECRET_DB;
const input=()=>JSON.parse(fs.readFileSync(0, "utf8")); const db=JSON.parse(fs.readFileSync(file));
if (args.includes("get")) {
	const ns=args[args.indexOf("-n")+1]; const pos=args.indexOf("get"); const v=db[ns];
	if (args[pos+1]!=="secret" || args[pos+2] !== (ns === "${control}" ? "${backupName}" : "${name}")) process.exit(1);
	if (v) process.stdout.write(JSON.stringify(v));
	else if (!args.includes("--ignore-not-found")) process.exit(1);
} else {
	const v=input(), ns=v.metadata.namespace;
	if (args.includes("replace")) {
		if (!db[ns] || db[ns].metadata.resourceVersion!==v.metadata.resourceVersion) process.exit(1);
	} else if (!args.includes("create") || db[ns]) process.exit(1);
	db[ns]=v; v.metadata.uid ??= "restored-uid"; v.metadata.resourceVersion="next"; fs.writeFileSync(file, JSON.stringify(db));
}
`,
	);
	chmodSync(join(dir, "kubectl"), 0o700);
	function run(
		action,
		uid = "original-namespace-uid",
		daysLater = 0,
		expectedError = "",
	) {
		const preload = join(dir, "clock.cjs");
		writeFileSync(
			preload,
			"Date.now = () => " + (Date.now() + daysLater * 86_400_000),
		);
		const result = spawnSync(
			process.execPath,
			[
				"--require",
				preload,
				program,
				action,
				slot,
				namespace,
				join(dir, "values.json"),
				uid,
			],
			{
				env: {
					...process.env,
					PATH: dir + ":" + process.env.PATH,
					AGENT_INFRA_KUBECONFIG: join(dir, "kubeconfig"),
					TEST_SECRET_DB: db,
					AGENT_INFRA_PREVIEW_CERTIFICATE_RECEIPT: join(dir, "receipt.json"),
				},
				encoding: "utf8",
			},
		);
		const output = result.stdout + result.stderr;
		if (expectedError) assert.equal(output.trim(), expectedError);
		assert(
			!output.includes(data["tls.key"]) &&
				!output.includes("BEGIN PRIVATE KEY"),
		);
		return result.status;
	}
	return {
		namespace,
		run,
		save,
		read,
		source,
		backup,
		data,
		receipt: () => JSON.parse(readFileSync(join(dir, "receipt.json"), "utf8")),
	};
}

function checkCertificateRecovery(t, slot) {
	const f = fixture(t, slot);
	const namespace = f.namespace;
	assert.equal(f.run("save"), 0);
	const saved = f.read();
	assert.equal(saved[control].type, "Opaque");
	assert.equal(saved[control].metadata.uid, "backup-uid");
	delete saved[namespace];
	f.save(saved);
	assert.equal(f.run("restore"), 0);
	const restored = f.read()[namespace];
	assert.equal(restored.type, "kubernetes.io/tls");
	assert.deepEqual(restored.data, f.data);
	assert.deepEqual(
		restored.metadata.annotations,
		f.source.metadata.annotations,
	);
	assert.equal(restored.metadata.ownerReferences, undefined);
	assert.equal(f.run("restore"), 0);
}
for (const slot of ["p1", "p2", "p3", "p4", "p5"]) {
	test(`${slot} saves and restores its issued TLS pair and issuer without the old owner`, (t) =>
		checkCertificateRecovery(t, slot));
}

test("an absent, mismatched or unowned certificate never authorizes destructive backup", (t) => {
	const f = fixture(t);
	const objects = () => ({
		[namespace]: structuredClone(f.source),
		[control]: structuredClone(f.backup),
	});
	for (const change of [
		(s) => {
			delete s[namespace];
		},
		(s) => {
			delete s[control];
		},
		(s) => {
			s[namespace].data["tls.key"] = s[namespace].data["tls.crt"];
		},
		(s) => {
			const pem = Buffer.from(
				s[namespace].data["tls.crt"],
				"base64",
			).toString();
			s[namespace].data["tls.crt"] = Buffer.from(
				pem + "\ncorrupt issuer chain",
			).toString("base64");
		},
		(s) => {
			s[namespace].data["ca.crt"] =
				Buffer.from("corrupt CA").toString("base64");
		},
		(s) => {
			s[namespace].metadata.annotations["cert-manager.io/issuer-name"] =
				"another";
		},
		(s) => {
			s[control].metadata.annotations = {};
		},
	]) {
		const state = objects();
		change(state);
		f.save(state);
		assert.notEqual(f.run("save"), 0);
		assert.deepEqual(f.read(), state);
	}
});

test("first use requires the pre-provisioned backup, and recovery rejects damaged backup data", (t) => {
	const f = fixture(t);
	f.save({ [control]: f.backup });
	assert.equal(f.run("restore"), 0);
	assert.equal(f.read()[namespace], undefined);
	f.save({ [control]: { ...f.backup, data: { "certificate.json": "bad" } } });
	assert.notEqual(f.run("restore"), 0);
	assert.equal(f.read()[namespace], undefined);
	f.save({});
	assert.notEqual(
		f.run("restore", undefined, 0, "PREVIEW_CERTIFICATE_MISSING_BACKUP_SLOT"),
		0,
	);
});

test("interrupted teardown can resume only with a verified backup from the confirmed namespace UID", (t) => {
	const f = fixture(t);
	assert.equal(f.run("save"), 0);
	const state = f.read();
	delete state[namespace];
	f.save(state);
	assert.notEqual(f.run("save"), 0);
	assert.notEqual(f.run("resume", "new-namespace-uid"), 0);
	assert.equal(f.run("resume"), 0);
});

test("certificates that expired while down restore the original key and let cert-manager renew", (t) => {
	const f = fixture(t);
	assert.equal(f.run("save"), 0);
	const state = f.read();
	delete state[namespace];
	f.save(state);
	assert.equal(f.run("restore", "recreated-uid", 31), 0);
	assert.deepEqual(f.read()[namespace].data, f.data);
	assert.equal(f.run("restore", "recreated-uid", 31), 0);
});

test("fresh destroy distinguishes a never-issued slot, restored material and the exact verified backup version", (t) => {
	const f = fixture(t);
	f.save({});
	assert.notEqual(f.run("check"), 0);
	f.save({ [control]: f.backup });
	assert.equal(f.run("check"), 0);
	assert.equal(f.run("save-fresh", "new-uid"), 0);
	assert.deepEqual(f.receipt(), {
		uid: "backup-uid",
		resourceVersion: "4",
		sourceNamespaceUid: "new-uid",
		state: "never-issued",
	});
	f.save({ [control]: f.backup, [namespace]: f.source });
	assert.equal(f.run("save-fresh", "old-uid"), 0);
	assert.equal(f.receipt().state, "saved");
	const kept = f.read()[control];
	f.save({ [control]: kept });
	assert.equal(f.run("save-fresh", "new-uid"), 0);
	assert.equal(f.receipt().state, "never-issued");
	assert.deepEqual(f.read()[control], kept);
	assert.equal(f.run("save-fresh", "old-uid"), 0);
	assert.equal(f.receipt().state, "saved");
	f.save({ [control]: { ...kept, data: { "certificate.json": "invalid" } } });
	assert.notEqual(f.run("save-fresh", "new-uid"), 0);
});
