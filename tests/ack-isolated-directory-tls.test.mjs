import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createServer } from "node:tls";
import {
	directoryTlsDigest,
	directoryTlsSecretBaseline,
	probeDirectoryLeaf,
	runDirectoryTls,
	validateDirectoryCertificates,
} from "../deploy/ack/isolated-directory-tls.ts";

const temp = mkdtempSync(join(tmpdir(), "synthetic-directory-tls-"));
after(() => rmSync(temp, { recursive: true, force: true }));
const openssl = (...args) =>
	execFileSync("openssl", args, { cwd: temp, stdio: "pipe" });
const read = (file) => readFileSync(join(temp, file));
const sha256 = (value) =>
	`sha256:${createHash("sha256").update(value).digest("hex")}`;
const namespace = "ack-community-m1-4405";
const names = ["agent-infra-directory", "enterprise-directory-sync"].flatMap(
	(name) =>
		[
			"",
			`.${namespace}`,
			`.${namespace}.svc`,
			`.${namespace}.svc.cluster.local`,
		].map((suffix) => name + suffix),
);
function ca(name) {
	openssl(
		"req",
		"-x509",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-subj",
		`/CN=${name}`,
		"-days",
		"120",
		"-keyout",
		`${name}.key`,
		"-out",
		`${name}.pem`,
	);
}
function csr(name) {
	openssl(
		"req",
		"-new",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-subj",
		"/CN=agent-infra-directory",
		"-keyout",
		`${name}.key`,
		"-out",
		`${name}.csr`,
	);
}
function leaf(
	name,
	{
		key = "directory",
		signer = "original",
		san = names,
		days = "30",
		usage = "serverAuth",
	} = {},
) {
	writeFileSync(
		join(temp, "ext"),
		`${[
			"basicConstraints=critical,CA:FALSE",
			"keyUsage=critical,digitalSignature,keyEncipherment",
			`extendedKeyUsage=${usage}`,
			`subjectAltName=${san.map((host) => `DNS:${host}`).join(",")}`,
		].join("\n")}\n`,
	);
	openssl(
		"x509",
		"-req",
		"-in",
		`${key}.csr`,
		"-CA",
		`${signer}.pem`,
		"-CAkey",
		`${signer}.key`,
		"-CAcreateserial",
		"-out",
		`${name}.pem`,
		"-days",
		days,
		"-extfile",
		"ext",
	);
	return read(`${name}.pem`);
}
ca("original");
ca("other");
csr("directory");
csr("other-key");
const oldLeaf = leaf("old", { days: "1" });
const newLeaf = leaf("new");
const caBundle = Buffer.concat([read("original.pem"), read("other.pem")]);
const signerSha256 = sha256(new X509Certificate(read("original.pem")).raw);
const originalKey = read("directory.key");
const valid = { oldLeaf, newLeaf, caBundle, signerSha256, originalKey };

test("only a current server leaf for the original names, signer, and key is admissible", () => {
	assert.doesNotThrow(() => validateDirectoryCertificates(valid));
	for (const replacement of [
		leaf("wrong-signer", { signer: "other" }),
		leaf("wrong-key", { key: "other-key" }),
		leaf("missing-name", { san: names.slice(1) }),
		leaf("wrong-usage", { usage: "clientAuth" }),
		leaf("expired", { days: "-1" }),
		leaf("past-ca", { days: "180" }),
		Buffer.concat([newLeaf, read("original.pem")]),
		oldLeaf,
	])
		assert.throws(() =>
			validateDirectoryCertificates({ ...valid, newLeaf: replacement }),
		);
	assert.throws(() =>
		validateDirectoryCertificates({ ...valid, caBundle: read("other.pem") }),
	);
	assert.throws(() =>
		validateDirectoryCertificates({ ...valid, originalKey: undefined }),
	);

	const timestamp = (days) =>
		`${new Date(Date.now() + days * 86_400_000)
			.toISOString()
			.slice(0, 19)
			.replace(/[-:T]/gu, "")}Z`;
	writeFileSync(join(temp, "index"), "");
	writeFileSync(join(temp, "serial"), "10\n");
	writeFileSync(
		join(temp, "ca.cnf"),
		`${[
			"[ca]",
			"default_ca=test",
			"[test]",
			"database=index",
			"serial=serial",
			"new_certs_dir=.",
			"certificate=original.pem",
			"private_key=original.key",
			"default_md=sha256",
			"policy=subject",
			"[subject]",
			"commonName=supplied",
		].join("\n")}\n`,
	);
	leaf("extension-template");
	writeFileSync(
		join(temp, "future-ext"),
		`[server]\n${read("ext").toString()}`,
	);
	openssl(
		"ca",
		"-config",
		"ca.cnf",
		"-batch",
		"-in",
		"directory.csr",
		"-out",
		"future.pem",
		"-notext",
		"-startdate",
		timestamp(1),
		"-enddate",
		timestamp(2),
		"-extfile",
		"future-ext",
		"-extensions",
		"server",
	);
	assert.throws(() =>
		validateDirectoryCertificates({ ...valid, newLeaf: read("future.pem") }),
	);
});

const release = "ack4519-d215";
const history = `sh.helm.release.v1.${release}.v`;
const runtime = "ack4519-directory-runtime-37c5bb09-r2";
const trust = "ack4519-directory-ca-native-oidc";
const name = "agent-infra-directory";
const rs = `${name}-somehash`;
const oldPod = `${rs}-old`;
const newPod = `${rs}-new`;
const encoded = (value) => Buffer.from(value).toString("base64");
const owner = (kind, name, uid) => [
	{ apiVersion: "apps/v1", kind, name, uid, controller: true },
];

function fixture() {
	const object = (kind, name, fields = {}) => ({
		kind,
		metadata: { name, uid: `${name}-uid`, resourceVersion: "10", namespace },
		...fields,
	});
	const installation = object("Namespace", namespace);
	installation.metadata.labels = {
		"agent-infra.agora.io/bootstrap-id": "original-installation",
	};
	const cluster = object("Namespace", "kube-system");
	const annotations = {
		"meta.helm.sh/release-name": release,
		"meta.helm.sh/release-namespace": namespace,
	};
	const volume = { name: "runtime", secret: { secretName: runtime } };
	const runtimeSpec = {
		volumes: [volume],
		containers: [
			{
				name: "directory",
				env: [
					{ name: "DIRECTORY_TLS_CERT_FILE", value: "/run/secrets/tls.crt" },
					{ name: "DIRECTORY_TLS_KEY_FILE", value: "/run/secrets/tls.key" },
				],
				volumeMounts: [
					{ name: "runtime", mountPath: "/run/secrets", readOnly: true },
				],
			},
		],
	};
	const directory = object("Deployment", name, {
		spec: { replicas: 1, template: { spec: runtimeSpec } },
	});
	directory.metadata.annotations = annotations;
	const api = object("Deployment", "agent-infra-api", {
		spec: {
			replicas: 2,
			template: {
				spec: {
					volumes: [
						{
							name: "directory-ca",
							secret: {
								secretName: trust,
								items: [{ key: "tls.crt", path: "tls.crt" }],
							},
						},
					],
					containers: [
						{
							name: "platform-api",
							env: [
								{
									name: "NODE_EXTRA_CA_CERTS",
									value: "/var/run/agent-infra/directory-ca/tls.crt",
								},
							],
							volumeMounts: [
								{
									name: "directory-ca",
									mountPath: "/var/run/agent-infra/directory-ca",
									readOnly: true,
								},
							],
						},
					],
				},
			},
		},
	});
	api.metadata.annotations = annotations;
	const state = object("Secret", `${history}29`, {
		type: "helm.sh/release.v1",
	});
	state.metadata.labels = {
		owner: "helm",
		name: release,
		version: "29",
		status: "deployed",
	};
	state.data = {
		release: encoded(
			encoded(
				JSON.stringify({
					name: release,
					namespace,
					version: 29,
					info: { status: "deployed" },
					config: {
						secrets: { directoryRuntime: runtime, directoryCa: trust },
					},
					manifest: `${JSON.stringify(directory)}\n---\n${JSON.stringify(api)}`,
				}),
			),
		),
	};
	const caSecret = object("Secret", trust, {
		data: { "tls.crt": encoded(caBundle) },
	});
	const runtimeSecret = object("Secret", runtime, {
		type: "Opaque",
		data: {
			"tls.crt": encoded(oldLeaf),
			"tls.key": encoded(originalKey),
			"read-token": encoded("private-fixture-token"),
		},
	});
	runtimeSecret.metadata.annotations = { keep: "value" };
	const replicaSet = object("ReplicaSet", rs, {
		spec: { replicas: 1, template: { spec: runtimeSpec } },
	});
	replicaSet.metadata.ownerReferences = owner(
		"Deployment",
		name,
		directory.metadata.uid,
	);
	const pod = object("Pod", oldPod, { spec: structuredClone(runtimeSpec) });
	pod.metadata.ownerReferences = owner(
		"ReplicaSet",
		rs,
		replicaSet.metadata.uid,
	);
	const replacement = object("Pod", newPod, {
		spec: structuredClone(runtimeSpec),
		status: {
			podIP: "10.1.1.1",
			conditions: [{ type: "Ready", status: "True" }],
		},
	});
	replacement.metadata.ownerReferences = structuredClone(
		pod.metadata.ownerReferences,
	);
	const input = {
		schemaVersion: 1,
		release,
		revision: 29,
		helmHistoryRetained: true,
		releaseSha256: sha256(state.data.release),
		target: {
			namespace,
			namespaceUid: installation.metadata.uid,
			clusterUid: cluster.metadata.uid,
			installationId: "original-installation",
		},
		directory: {
			uid: directory.metadata.uid,
			specSha256: directoryTlsDigest(directory.spec),
		},
		api: { uid: api.metadata.uid, specSha256: directoryTlsDigest(api.spec) },
		runtimeSecret: {
			uid: runtimeSecret.metadata.uid,
			baselineSha256: directoryTlsSecretBaseline(runtimeSecret),
		},
		ca: { uid: caSecret.metadata.uid, sha256: sha256(caBundle), signerSha256 },
		replicaSet: { name: rs, uid: replicaSet.metadata.uid },
		oldPod: { name: oldPod, uid: pod.metadata.uid },
		dnsName: name,
	};
	const supply = object("Secret", "ack4405-maintenance", {
		data: {
			"directory-tls.json": encoded(JSON.stringify(input)),
			"directory-old-leaf.pem": encoded(oldLeaf),
			"directory-new-leaf.pem": encoded(newLeaf),
		},
	});
	const objects = new Map(
		[
			installation,
			cluster,
			directory,
			api,
			state,
			caSecret,
			runtimeSecret,
			replicaSet,
			pod,
			supply,
		].map((item) => [`${item.kind.toLowerCase()}/${item.metadata.name}`, item]),
	);
	const calls = [];
	const faults = {};
	function kube(args, body) {
		const [verb, kind, id] = args;
		const key = `${kind}/${id}`;
		if (verb === "get") {
			faults.read?.(key);
			if (kind === "pods")
				return JSON.stringify({
					items: [...objects]
						.filter(([key]) => key.startsWith("pod/"))
						.map(([, item]) => item),
				});
			const current = objects.get(key);
			if (!current && args.includes("--ignore-not-found")) return "";
			assert.ok(current, key);
			return JSON.stringify(current);
		}
		calls.push([args, JSON.parse(body)]);
		if (verb === "patch") {
			assert.equal(key, `secret/${runtime}`);
			const [uid, version, old, next] = JSON.parse(body);
			assert.deepEqual(
				[uid, version, old],
				[
					{
						op: "test",
						path: "/metadata/uid",
						value: runtimeSecret.metadata.uid,
					},
					{
						op: "test",
						path: "/metadata/resourceVersion",
						value: runtimeSecret.metadata.resourceVersion,
					},
					{
						op: "test",
						path: "/data/tls.crt",
						value: runtimeSecret.data["tls.crt"],
					},
				],
			);
			assert.deepEqual(next, {
				op: "replace",
				path: "/data/tls.crt",
				value: encoded(newLeaf),
			});
			const changed = structuredClone(runtimeSecret);
			changed.data["tls.crt"] = next.value;
			if (args.includes("--dry-run=server")) {
				faults.dryRun?.(changed);
			} else {
				faults.beforePatch?.();
				runtimeSecret.data["tls.crt"] = next.value;
				runtimeSecret.metadata.resourceVersion = "11";
				faults.afterPatch?.();
			}
			return JSON.stringify(changed);
		}
		assert.equal(verb, "delete");
		assert.equal(kind, "--raw");
		assert.equal(id, `/api/v1/namespaces/${namespace}/pods/${oldPod}`);
		assert.equal(runtimeSecret.data["tls.crt"], encoded(newLeaf));
		assert.deepEqual(JSON.parse(body).preconditions, {
			uid: pod.metadata.uid,
			resourceVersion: pod.metadata.resourceVersion,
		});
		faults.beforeDelete?.();
		objects.delete(`pod/${oldPod}`);
		objects.set(`pod/${newPod}`, replacement);
		faults.afterDelete?.();
		return "";
	}
	const receipts = [];
	const report = {
		stdout: (line) => receipts.push(JSON.parse(line)),
		stderr: (line) => receipts.push(line),
	};
	const env = {
		GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_SHA: "a".repeat(40),
		GITHUB_WORKFLOW_REF:
			"AgoraIO-Extensions/agent-infra/.github/workflows/renew-ack-4405-directory-tls.yml@refs/heads/main",
	};
	return {
		input,
		directory,
		api,
		pod,
		replacement,
		replicaSet,
		runtimeSecret,
		caSecret,
		objects,
		faults,
		calls,
		receipts,
		env,
		saveInput() {
			supply.data["directory-tls.json"] = encoded(JSON.stringify(input));
		},
		run: () =>
			runDirectoryTls(env, report, {
				kube,
				probe: (...args) => faults.probe?.(...args) ?? Promise.resolve(true),
				wait: async () => {},
			}),
	};
}

test("read back the cert-only CAS before replacing the one bound Pod", async () => {
	const f = fixture();
	const baseline = directoryTlsSecretBaseline(f.runtimeSecret);
	assert.equal(await f.run(), 0);
	assert.deepEqual(
		f.calls.map(([args]) => args[0]),
		["patch", "patch", "delete"],
	);
	assert.equal(directoryTlsSecretBaseline(f.runtimeSecret), baseline);
	assert.deepEqual(f.receipts[0], {
		kind: "ack-4405-directory-tls",
		executorSource: "a".repeat(40),
		certificateUpdate: "confirmed",
		oldPodOperation: "accepted",
		replacementReady: true,
		leafAdopted: true,
		apiDirectoryTlsVerified: false,
		administratorLoginVerified: false,
		c1OwnerVerified: false,
	});
	f.calls.length = 0;
	assert.equal(await f.run(), 0);
	assert.deepEqual(f.calls, []);
	assert.equal(f.receipts[1].oldPodOperation, "original-absent");
});

test("binding mismatches and drift stop before any persistent write", async () => {
	for (const alter of [
		(f) => {
			f.env.GITHUB_REF_PROTECTED = "false";
		},
		(f) => {
			f.input.target.clusterUid = "another-cluster";
		},
		(f) => {
			f.input.target.namespaceUid = "recreated-namespace";
		},
		(f) => {
			f.input.target.installationId = "another-installation";
		},
		(f) => {
			f.input.revision = 28;
		},
		(f) => {
			f.input.releaseSha256 = sha256("different history");
		},
		(f) => {
			delete f.input.ca.sha256;
		},
		(f) => {
			f.caSecret.data["tls.crt"] = encoded(read("other.pem"));
		},
		(f) => {
			f.objects.set(`secret/${history}30`, {
				kind: "Secret",
				metadata: {
					name: `${history}30`,
					namespace,
					uid: "successor",
					resourceVersion: "1",
				},
			});
		},
		(f) => {
			f.directory.spec.replicas = 2;
		},
		(f) => {
			f.api.metadata.uid = "recreated-api";
		},
		(f) => {
			f.replicaSet.metadata.ownerReferences[0].uid = "other-deployment";
		},
		(f) => {
			f.pod.metadata.uid = "reused-pod-name";
		},
		(f) => {
			f.pod.metadata.ownerReferences[0].uid = "other-replicaset";
		},
		(f) => {
			f.pod.spec.volumes.push({
				name: "data",
				persistentVolumeClaim: { claimName: "business-data" },
			});
		},
		(f) => {
			f.runtimeSecret.metadata.annotations.keep = "drift";
		},
		(f) => {
			f.runtimeSecret.data["tls.crt"] = encoded("third value");
		},
		(f) => {
			f.objects.delete(`pod/${oldPod}`);
		},
		(f) => {
			f.faults.dryRun = () => {
				f.pod.metadata.resourceVersion = "11";
			};
		},
		(f) => {
			f.faults.dryRun = (changed) => {
				changed.metadata.annotations.keep = "admission changed it";
			};
		},
	]) {
		const f = fixture();
		alter(f);
		f.saveInput();
		assert.equal(await f.run(), 1, alter.toString());
		assert.ok(
			f.calls.every(([args]) => args.includes("--dry-run=server")),
			alter.toString(),
		);
		assert.equal(f.receipts.at(-1).certificateUpdate, "not-attempted");
	}
});

test("lost patch and delete replies are resolved by readback of the same operation", async () => {
	const f = fixture();
	const loseReply = () => {
		throw Error("raw child error private-fixture-token");
	};
	f.faults.afterPatch = loseReply;
	f.faults.afterDelete = loseReply;
	assert.equal(await f.run(), 0);
	assert.equal(f.receipts[0].certificateUpdate, "confirmed");
	assert.equal(f.receipts[0].oldPodOperation, "original-absent");
	assert.equal(f.receipts[0].leafAdopted, true);
	assert.ok(!JSON.stringify(f.receipts).includes("private-fixture-token"));
	assert.deepEqual(
		f.calls.map(([args]) => args[0]),
		["patch", "patch", "delete"],
	);
});

test("failed CAS, unavailable readback, and unconfirmed delete never trigger a later write", async () => {
	const reject = () => {
		throw Error("operation rejected or unreadable");
	};
	for (const afterPatch of [false, true]) {
		const f = fixture();
		if (afterPatch) {
			f.faults.afterPatch = () => {
				f.faults.read = reject;
			};
		} else {
			f.faults.beforePatch = reject;
		}
		assert.equal(await f.run(), 1);
		assert.deepEqual(
			f.calls.map(([args]) => args[0]),
			["patch", "patch"],
		);
		assert.equal(f.receipts.at(-1).certificateUpdate, "unknown");
		assert.equal(f.receipts.at(-1).oldPodOperation, "not-attempted");
	}
	const f = fixture();
	f.faults.beforeDelete = reject;
	assert.equal(await f.run(), 1);
	assert.equal(f.receipts.at(-1).oldPodOperation, "unknown");
	assert.deepEqual(
		f.calls.map(([args]) => args[0]),
		["patch", "patch", "delete"],
	);
});

test("replacement Ready without verified TLS stays pending and retry leaves it running", async () => {
	const f = fixture();
	f.faults.probe = async () => false;
	assert.equal(await f.run(), 1);
	assert.equal(f.receipts.at(-1).replacementReady, true);
	assert.equal(f.receipts.at(-1).leafAdopted, false);
	f.calls.length = 0;
	assert.equal(await f.run(), 1);
	assert.deepEqual(f.calls, []);
});

test("real TLS probe requires the original CA, hostname, and expected leaf fingerprint", async () => {
	const server = createServer({ key: originalKey, cert: newLeaf }, (socket) =>
		socket.end(),
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const { port } = server.address();
		const expected = sha256(new X509Certificate(newLeaf).raw);
		assert.equal(
			await probeDirectoryLeaf("127.0.0.1", caBundle, expected, port),
			true,
		);
		assert.equal(
			await probeDirectoryLeaf("127.0.0.1", read("other.pem"), expected, port),
			false,
		);
		assert.equal(
			await probeDirectoryLeaf(
				"127.0.0.1",
				caBundle,
				sha256("other leaf"),
				port,
			),
			false,
		);
		server.setSecureContext({
			key: originalKey,
			cert: leaf("wrong-dns", { san: ["unrelated-service"] }),
		});
		assert.equal(
			await probeDirectoryLeaf(
				"127.0.0.1",
				caBundle,
				sha256(new X509Certificate(read("wrong-dns.pem")).raw),
				port,
			),
			false,
		);
	} finally {
		await new Promise((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve())),
		);
	}
});
