import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { runPreviewSingleAgentRollback } from "../deploy/ack/preview-single-agent-rollback.ts";

const release = "agent-infra";
const namespace = "agent-infra-preview-p1";
const service = "agent-infra-postgres";
const revision = "10";
const clusterUid = "fixture-cluster";
const install = {
	namespaceUid: "11111111-1111-4111-8111-111111111111",
	installationId: "22222222-2222-4222-8222-222222222222",
};
const bootstrap = "agent-infra.agora.io/bootstrap-id";
const targetFile = "standard-template-target.json";
const embeddedFile = "standard-template-release.json";
const sql = readFileSync(
	new URL(
		"../deploy/ack/operator/single-agent-release-compat.sql",
		import.meta.url,
	),
);
const hash = (x) => createHash("sha256").update(x).digest("hex");
const encode = (x) => Buffer.from(x).toString("base64");
const canary = "SYNTHETIC_PRIVATE_DO_NOT_OUTPUT";
const url = (role, db, secret = canary) =>
	`postgresql://${role}:${secret}@${service}.${namespace}.svc:5432/${db}`;
const plain = { configuration: { api: {} } };
const dbName = "fixture_db";
const appRole = "fixture_runtime";
const adminRole = "fixture_final_admin";
const dbSecret = "p1-protected-db";
const adminSecret = "p1-protected-admin";
const path = ".secrets/p1/material/projected-db-url";
const history = [
	{ revision: 10, status: "superseded" },
	{ revision: 11, status: "deployed" },
];

function managed(
	connection = url(appRole, dbName, "other-synthetic-password"),
) {
	return {
		configuration: { api: { [targetFile]: encode("{}") } },
		postgres: {
			enabled: true,
			adminUser: adminRole,
			adminSecret,
			bootstrapInstallationId: install.installationId,
		},
		chartSecrets: {
			enabled: true,
			items: { [dbSecret]: { data: { url: encode(connection) } } },
		},
		secrets: { database: dbSecret },
	};
}

function fixture(t, { database = true } = {}) {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "p1-single-agent-rollback-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const save = (file, data) => {
		const name = join(root, file);
		mkdirSync(dirname(name), { recursive: true, mode: 0o700 });
		writeFileSync(
			name,
			typeof data === "string" ? data : JSON.stringify(data),
			{ mode: 0o600 },
		);
		return name;
	};
	const kubeconfig = save("selected-kubeconfig", canary);
	const target = {
		deploymentRoot: root,
		environment: "p1",
		namespace,
		release,
		kubeconfig,
		clusterUid,
		installation: { ...install },
	};
	save("environments/p1/lane.json", {
		environment: "p1",
		namespace,
		release,
		cluster: { kubeSystemUid: clusterUid },
	});
	save(".secrets/p1/material/installation.json", {
		schemaVersion: 1,
		environment: "p1",
		namespace,
		...install,
	});
	if (database) {
		save("values-p1.yaml", {
			chartSecrets: { enabled: true },
			postgres: { enabled: true, adminUser: "fixture_base_admin" },
			secrets: { database: "base-db" },
		});
		save("values-generic-chart-p1.yaml", {
			postgres: { adminUser: "fixture_overlay_admin", adminSecret },
			secrets: { database: dbSecret },
		});
		save("environments/p1/certificate.json", {
			postgres: { adminUser: adminRole },
		});
		save(".secrets/p1/secrets.json", {
			items: {
				[dbSecret]: { keys: { url: path.slice(".secrets/p1/".length) } },
				[adminSecret]: { keys: { password: "material/admin-password-unused" } },
			},
		});
		save(path, url(appRole, dbName));
	}
	const state = {
		history: structuredClone(history),
		rows: { 10: plain, 11: managed() },
		drift: undefined,
		failure: undefined,
	};
	const calls = [];
	const writes = [];
	const start = (command, argv, options) => {
		assert.deepEqual(argv.slice(0, 2), ["--kubeconfig", kubeconfig]);
		assert.equal(options.encoding, "utf8");
		const args = argv.slice(2);
		if (command === "helm") {
			assert.equal(options.input, undefined);
			assert.deepEqual(options.stdio, ["ignore", "pipe", "pipe"]);
			assert.equal(args[args.indexOf("-n") + 1], namespace);
			assert.equal(args[args[0] === "history" ? 1 : 2], release);
			const key =
				args[0] === "history"
					? "history"
					: args[args.indexOf("--revision") + 1];
			calls.push(key);
			return {
				status: 0,
				stdout: JSON.stringify(
					key === "history" ? state.history : state.rows[key],
				),
			};
		}
		if (args.includes("exec")) {
			calls.push("write");
			assert.deepEqual(options.stdio, ["pipe", "pipe", "pipe"]);
			assert.ok(
				!argv.some((x) => x.includes(canary) || x.includes(sql.toString())),
			);
			assert.deepEqual(args.slice(-2), ["-f", "-"]);
			assert.ok(
				args.includes("-i") &&
					args.includes("release_record=null") &&
					!args.some((x) => x.startsWith("next_release_record=")),
			);
			const child = spawnSync(
				process.execPath,
				[
					"--input-type=commonjs",
					"-e",
					'const x=require("fs").readFileSync(0); console.log(x.length+":"+require("crypto").createHash("sha256").update(x).digest("hex"));',
				],
				options,
			);
			assert.equal(child.status, 0);
			writes.push({ bytes: child.stdout.trim(), args });
			state.drift?.("write");
			if (state.failure === "unknown")
				return {
					status: null,
					stdout: canary,
					stderr: canary,
					error: new Error(canary),
				};
			return {
				status: state.failure === "nonzero" ? 7 : 0,
				stdout: canary,
				stderr: canary,
			};
		}
		assert.equal(options.input, undefined);
		const name = args[args.indexOf("namespace") + 1];
		calls.push(name);
		state.drift?.(name);
		const metadata =
			name === "kube-system"
				? { name, uid: state.clusterUid ?? clusterUid }
				: {
						name,
						uid: state.namespaceUid ?? install.namespaceUid,
						labels: {
							"agent-infra.agora.io/environment": "p1",
							[bootstrap]: state.installationId ?? install.installationId,
						},
					};
		return {
			status: 0,
			stdout: JSON.stringify({ kind: "Namespace", metadata }),
		};
	};
	const run = (phase = "rollback", override = {}) =>
		runPreviewSingleAgentRollback(
			{ ...target, ...override },
			{ phase, revision },
			start,
		);
	return { run, save, root, calls, writes, state, target };
}

test("p1 validates and revokes a managed current release, using the full SQL through private stdin once", (t) => {
	const f = fixture(t);
	assert.deepEqual(f.run("rollback-check"), { status: 0, stdout: "" });
	assert.deepEqual(f.calls, ["kube-system", namespace, "10", "history", "11"]);
	assert.deepEqual(f.writes, []);
	f.calls.length = 0;
	assert.deepEqual(f.run(), { status: 0, stdout: "" });
	assert.deepEqual(f.calls, [
		"kube-system",
		namespace,
		"10",
		"history",
		"11",
		"kube-system",
		namespace,
		"write",
	]);
	assert.equal(f.writes.length, 1);
	const [{ bytes, args }] = f.writes;
	assert.equal(bytes, `${sql.length}:${hash(sql)}`);
	assert.ok(
		args.includes(adminRole) &&
			args.includes(`database_name=${dbName}`) &&
			args.includes(`application_role=${appRole}`),
	);
});

test("unmanaged history runs without database files; embedded historical authorization is refused", (t) => {
	const f = fixture(t, { database: false });
	f.state.rows[11] = plain;
	assert.deepEqual(f.run(), { status: 0, stdout: "" });
	f.state.rows[10] = { configuration: { api: { [embeddedFile]: canary } } };
	assert.deepEqual(f.run(), {
		status: 1,
		stdout: "",
		errorCode: "SINGLE_AGENT_RELEASE_LEGACY_BINDING",
	});
	assert.deepEqual(f.writes, []);
});

test("failed upgrade revokes the previous successful grant once", (t) => {
	const f = fixture(t);
	f.state.history = [
		{ revision: 10, status: "superseded" },
		{ revision: 11, status: "superseded" },
		{ revision: 12, status: "failed" },
	];
	f.state.rows[12] = plain;
	assert.deepEqual(f.run(), { status: 0, stdout: "" });
	assert.deepEqual(
		f.calls.filter((x) => /^\d/u.test(x)),
		["10", "12", "11"],
	);
	assert.equal(f.writes.length, 1);
});

for (const failure of ["unknown", "nonzero"]) {
	test(`the ${failure} transaction result never replays or exposes input and output`, (t) => {
		const f = fixture(t);
		f.state.failure = failure;
		assert.deepEqual(f.run(), {
			status: 1,
			stdout: "",
			errorCode: "SINGLE_AGENT_RELEASE_KUBECTL_FAILED",
		});
		assert.equal(f.writes.length, 1);
		assert.equal(f.writes[0].bytes, `${sql.length}:${hash(sql)}`);
	});
}

test("different scope, cluster or installation never reaches history or SQL", (t) => {
	const f = fixture(t);
	assert.equal(f.run("rollback", { environment: "p2" }).status, 1);
	assert.equal(f.run("rollback", { helmHistoryNamespace: "other" }).status, 1);
	assert.deepEqual(f.calls, []);
	f.state.clusterUid = "different";
	assert.equal(f.run().status, 1);
	assert.deepEqual(f.calls, ["kube-system"]);
	f.state.clusterUid = clusterUid;
	f.state.installationId = "different";
	assert.equal(f.run().status, 1);
	assert.deepEqual(f.calls, ["kube-system", "kube-system", namespace]);
	assert.deepEqual(f.writes, []);
});

test("untrusted historical values and linked DB material never decide the write target", (t) => {
	const f = fixture(t);
	f.state.rows[11] = managed(url("different", dbName));
	assert.deepEqual(f.run(), {
		status: 1,
		stdout: "",
		errorCode: "SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED",
	});
	f.state.rows[11] = managed();
	const original = join(f.root, path);
	const foreign = f.save("outside-p1", url(appRole, dbName));
	rmSync(original);
	symlinkSync(foreign, original);
	assert.deepEqual(f.run("rollback-check"), {
		status: 1,
		stdout: "",
		errorCode: "SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED",
	});
	assert.deepEqual(f.writes, []);
});

test("protected SQL inputs changed before or after the transaction fail without replay", (t) => {
	const f = fixture(t);
	let namespaceReads = 0;
	f.state.drift = (name) => {
		if (name === namespace && ++namespaceReads === 2)
			f.save(path, url(appRole, dbName, "changed"));
	};
	assert.deepEqual(f.run(), {
		status: 1,
		stdout: "",
		errorCode: "SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED",
	});
	assert.deepEqual(f.writes, []);
	f.save(path, url(appRole, dbName));
	f.state.drift = (name) => {
		if (name === "write") f.save(path, url(appRole, dbName, "changed"));
	};
	assert.deepEqual(f.run(), {
		status: 1,
		stdout: "",
		errorCode: "SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED",
	});
	assert.equal(f.writes.length, 1);
});

test("rollback to a managed destination checks it without creating or renewing any grant", (t) => {
	const f = fixture(t);
	f.state.rows[10] = managed();
	f.state.rows[11] = plain;
	assert.deepEqual(f.run(), { status: 0, stdout: "" });
	assert.deepEqual(f.calls, ["kube-system", namespace, "10", "history", "11"]);
	assert.deepEqual(f.writes, []);
});

test("the renderer's last overlay and Secret mapping must not redirect the approved database", (t) => {
	const f = fixture(t);
	for (const overlay of [
		{ workloadNamespace: "foreign", postgres: { adminUser: adminRole } },
		{ postgres: { adminUser: adminRole }, secrets: { database: "redirected" } },
		{
			postgres: { adminUser: adminRole },
			chartSecrets: {
				items: { [dbSecret]: { data: { url: encode(url(appRole, dbName)) } } },
			},
		},
		{
			postgres: { adminUser: adminRole, bootstrapInstallationId: "different" },
		},
	]) {
		f.save("environments/p1/certificate.json", overlay);
		assert.deepEqual(f.run(), {
			status: 1,
			stdout: "",
			errorCode: "SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED",
		});
	}
	f.save("environments/p1/certificate.json", {
		postgres: { adminUser: adminRole },
	});
	f.save(".secrets/p1/secrets.json", {
		items: {
			[dbSecret]: { keys: { url: "material/../../outside" } },
			[adminSecret]: { keys: { password: "material/nominal-admin" } },
		},
	});
	assert.deepEqual(f.run(), {
		status: 1,
		stdout: "",
		errorCode: "SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED",
	});
	assert.deepEqual(f.writes, []);
});

test("namespace identity or kubeconfig drift before use stops without an attempted write", (t) => {
	const f = fixture(t);
	let calls = 0;
	f.state.drift = (name) => {
		if (name === namespace && ++calls === 2) f.state.namespaceUid = "foreign";
	};
	assert.deepEqual(f.run(), {
		status: 1,
		stdout: "",
		errorCode: "SINGLE_AGENT_RELEASE_PREVIEW_TARGET_INVALID",
	});
	assert.deepEqual(f.writes, []);
	f.state.namespaceUid = install.namespaceUid;
	f.state.drift = (name) => {
		if (name === "kube-system") f.save("selected-kubeconfig", "changed config");
	};
	assert.deepEqual(f.run(), {
		status: 1,
		stdout: "",
		errorCode: "SINGLE_AGENT_RELEASE_PREVIEW_TARGET_INVALID",
	});
	assert.deepEqual(f.writes, []);
});

test("historical Secret names and passwords can differ while the protected logical database remains the same", (t) => {
	const f = fixture(t);
	const previous = managed();
	const distinct = "former-database";
	previous.chartSecrets.items = {
		[distinct]: previous.chartSecrets.items[dbSecret],
	};
	previous.secrets.database = distinct;
	previous.postgres.adminSecret = "former-admin";
	f.state.rows[11] = previous;
	assert.deepEqual(f.run(), { status: 0, stdout: "" });
	assert.equal(f.writes.length, 1);
	assert.ok(f.writes[0].args.includes(adminRole));
	assert.ok(f.writes[0].args.includes(`database_name=${dbName}`));
	assert.ok(f.writes[0].args.includes(`application_role=${appRole}`));
	previous.postgres.adminUser = "foreign_administrator";
	assert.equal(f.run().errorCode, "SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED");
	assert.equal(f.writes.length, 1);
});

test("a p1 material byte-order mark cannot change how the protected URL is interpreted", (t) => {
	const f = fixture(t);
	f.save(path, `\uFEFF${url(appRole, dbName)}`);
	assert.deepEqual(f.run(), {
		status: 1,
		stdout: "",
		errorCode: "SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED",
	});
	assert.deepEqual(f.writes, []);
});
