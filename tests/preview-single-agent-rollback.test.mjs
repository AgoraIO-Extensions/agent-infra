import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { deployRollback } from "../deploy/ack/deploy-rollback.ts";
import { runPreviewSingleAgentRollback } from "../deploy/ack/preview-single-agent-rollback.ts";

const release = "agent-infra";

import { prepareRollbackExecutor } from "./support/deploy-rollback-fixture.mjs";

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
	return { run, start, save, root, calls, writes, state, target };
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

test("formal p1 rollback uses the bound single Agent stages in both executor forms", async (t) => {
	for (const archive of [false, true]) {
		for (const [scenario, code, cause] of [
			["check"],
			[
				"historical binding",
				"DEPLOY_ROLLBACK_AGENT_CHECK_FAILED",
				"SINGLE_AGENT_RELEASE_LEGACY_BINDING",
			],
			["unmanaged"],
			["bound target"],
			["failed upgrade"],
			["approval refusal", "DEPLOY_ROLLBACK_APPROVAL_CHANGED"],
			[
				"installation drift",
				"DEPLOY_ROLLBACK_AGENT_REVOKE_FAILED",
				"SINGLE_AGENT_RELEASE_PREVIEW_TARGET_INVALID",
			],
			[
				"source drift",
				"DEPLOY_ROLLBACK_PREVIEW_EXECUTOR_UNVERIFIED",
				"P1_EXECUTOR_CHECKOUT_MISMATCH",
			],
			[
				"replacement tree",
				"DEPLOY_ROLLBACK_PREVIEW_EXECUTOR_UNVERIFIED",
				"P1_EXECUTOR_CHECKOUT_MISMATCH",
			],
			[
				"late SQL drift",
				"DEPLOY_ROLLBACK_PREVIEW_EXECUTOR_UNVERIFIED",
				"P1_EXECUTOR_CHECKOUT_MISMATCH",
			],
			[
				"unknown and cleanup failure",
				"DEPLOY_ROLLBACK_AGENT_REVOKE_FAILED",
				"SINGLE_AGENT_RELEASE_KUBECTL_FAILED",
			],
		]) {
			await t.test(`${archive ? "archive" : "checkout"} ${scenario}`, (tt) => {
				const f = fixture(tt, { database: scenario !== "unmanaged" });
				const source = prepareRollbackExecutor(
					join(f.root, "executor"),
					archive,
				);
				const commit = "a".repeat(40);
				const trace = [];
				const sqlPath = "deploy/ack/operator/single-agent-release-compat.sql";
				const changeSql = () => {
					source.git("update-index", "--assume-unchanged", sqlPath);
					writeFileSync(join(source.root, sqlPath), "altered");
					assert.equal(source.git("diff-files", "--name-only"), "");
				};
				if (scenario === "late SQL drift") {
					let namespaceReads = 0;
					f.state.drift = (name) => {
						if (name === namespace && ++namespaceReads === 3) changeSql();
					};
				}
				if (scenario === "unmanaged") f.state.rows[11] = plain;
				if (scenario === "historical binding") {
					f.state.rows[10] = {
						configuration: { api: { [embeddedFile]: canary } },
					};
				}
				const failed = scenario === "failed upgrade";
				if (failed) {
					f.state.history[1].status = "superseded";
					f.state.history.push({ revision: 12, status: "failed" });
					f.state.rows[12] = plain;
				}
				if (scenario === "unknown and cleanup failure")
					f.state.failure = "unknown";
				const current = failed ? 12 : 11;
				const selected = {
					...f.target,
					installation: { ...f.target.installation },
					chart: source.chart,
					productionHosts: [],
					approval: { deploymentCommit: commit, fromRevision: String(current) },
				};
				const act = (name, stdout = "", status = 0) => {
					trace.push(name);
					return { status, stdout };
				};
				const run = (tool, args, options) => {
					if (tool === "kubectl") {
						assert.deepEqual(args.slice(0, 2), [
							"--kubeconfig",
							f.target.kubeconfig,
						]);
						if (args.includes("kube-system")) return act("cluster", clusterUid);
						if (args.includes("ingress")) return act("ingress", '{"items":[]}');
						assert.ok(args.includes(namespace));
						return act(
							"namespace",
							JSON.stringify({
								metadata: {
									uid: install.namespaceUid,
									labels: {
										"agent-infra.agora.io/environment": "p1",
										[bootstrap]: install.installationId,
									},
								},
							}),
						);
					}
					if (tool === "helm") {
						assert.deepEqual(args.slice(0, 2), [
							"--kubeconfig",
							f.target.kubeconfig,
						]);
						assert.equal(args[args.indexOf("-n") + 1], namespace);
						if (args[2] === "history")
							return act("history", JSON.stringify(f.state.history));
						if (args[3] === "manifest")
							return act("manifest", "kind: Deployment\n");
						if (args[3] === "values") return act("publication-values", "{}");
						if (args[2] === "rollback") {
							assert.deepEqual(args.slice(3, 5), [release, revision]);
							return act("helm-rollback");
						}
						assert.equal(args[2], "test");
						assert.equal(args[3], release);
						return act("helm-test");
					}
					switch (args[0].split("/").at(-1)) {
						case "preview-slot-writer.ts":
							if (args[1] === "changing") return act("changing", "42\n");
							assert.deepEqual(args.slice(1), [
								"reconcile",
								namespace,
								release,
								"42",
							]);
							return act(
								"reconcile",
								canary,
								scenario === "unknown and cleanup failure" ? 7 : 0,
							);
						case "networkpolicy-gate.mjs":
							return act("network");
						case "template-publication-deploy.ts":
							return act("publication-plan", '[{"id":"fixture"}]');
						case "template-publication-run.ts":
							return act("publication-check");
						case "deploy-gate.mjs":
							assert.deepEqual(args.slice(1), [
								"--env",
								"p1",
								"--rollback-from",
								String(current),
							]);
							assert.equal(options.env.PLANNED_HELM_COMMIT, commit);
							if (scenario === "installation drift")
								f.state.namespaceUid = "different";
							if (scenario === "bound target") {
								selected.kubeconfig = f.save("other-kubeconfig", canary);
								selected.installation.namespaceUid = "different";
							}
							if (scenario === "source drift") changeSql();
							if (scenario === "replacement tree") {
								const file = "deploy/ack/database-initialization.ts";
								writeFileSync(join(source.root, file), "replacement");
								source.git("add", file);
								if (archive) {
									writeFileSync(
										source.metadata,
										JSON.stringify({
											sha: source.env.GITHUB_SHA,
											tree: { sha: source.git("write-tree") },
										}),
									);
								} else {
									source.git("commit", "--amend", "--no-edit", "--no-gpg-sign");
									source.env.GITHUB_SHA = source.git("rev-parse", "HEAD");
								}
							}
							return act(
								"approval",
								"",
								scenario === "approval refusal" ? 7 : 0,
							);
						default:
							assert.fail(`Unexpected rollback command: ${args[0]}`);
					}
				};
				const invoke = () =>
					deployRollback(
						selected,
						scenario === "check" ? [revision, "--check"] : [revision],
						{
							executorEnvironment: source.env,
							confirm: () => {
								trace.push("confirm");
								return true;
							},
							run,
							singleAgentStart: (tool, args, options) => {
								const result = f.start(tool, args, options);
								trace.push(`agent:${f.calls.at(-1)}`);
								return result;
							},
						},
					);
				if (code) {
					assert.throws(invoke, (error) => {
						assert.equal(error.message, code);
						assert.equal(error.cause?.message, cause);
						assert.equal(
							error.exitCode,
							cause?.startsWith("SINGLE_AGENT_") ? 1 : 2,
						);
						assert.doesNotMatch(String(error.stack), new RegExp(canary, "u"));
						return true;
					});
				} else {
					assert.deepEqual(invoke(), {
						checkOnly: scenario === "check",
						targetRevision: revision,
						currentRevision: current,
					});
				}

				const numeric = trace.filter((step) => /^agent:\d+$/u.test(step));
				const revisions = failed ? ["10", "12", "11"] : ["10", "11"];
				const writes =
					failed ||
					["bound target", "unknown and cleanup failure"].includes(scenario);
				assert.deepEqual(
					numeric,
					(scenario === "historical binding"
						? ["10"]
						: writes || ["unmanaged", "late SQL drift"].includes(scenario)
							? [...revisions, ...revisions]
							: revisions
					).map((item) => `agent:${item}`),
				);
				assert.equal(f.writes.length, Number(writes));
				if (writes) {
					assert.equal(f.writes[0].bytes, `${sql.length}:${hash(sql)}`);
					assert.ok(f.writes[0].args.includes(adminRole));
				}
				const ordered =
					scenario === "check"
						? ["network", "agent:10", "publication-plan", "publication-check"]
						: scenario === "historical binding"
							? ["confirm", "changing", "network", "agent:10", "reconcile"]
							: [
									"confirm",
									"changing",
									"network",
									"agent:10",
									"publication-plan",
									"publication-check",
									"approval",
									...(writes ? ["agent:write"] : []),
									...(!code ? ["helm-rollback", "helm-test"] : []),
									"reconcile",
								];
				const gateNames = new Set([
					...ordered,
					"confirm",
					"changing",
					"approval",
					"agent:write",
					"helm-rollback",
					"helm-test",
					"reconcile",
				]);
				assert.deepEqual(
					trace.filter(
						(name, index) =>
							(gateNames.has(name) && name !== "agent:10") ||
							(name === "agent:10" && index === trace.indexOf(name)),
					),
					ordered,
				);
			});
		}
	}
});

function observeNativeRollback(t, f) {
	const bin = join(f.root, "native-bin");
	const log = f.save("native-trace", "");
	mkdirSync(bin);
	const cli = `#!/usr/bin/env node
const { appendFileSync, readFileSync, statSync } = require("node:fs");
const { createHash } = require("node:crypto");
const { basename } = require("node:path");
const { strict: assert } = require("node:assert");
const [option, path, ...args] = process.argv.slice(2);
const fixture = ${JSON.stringify({ kubeconfig: f.target.kubeconfig, clusterUid, namespace, install, rows: f.state.rows, history: f.state.history, log })};
assert.equal(option, "--kubeconfig");
assert.equal(path, fixture.kubeconfig);
const file = statSync(path, { bigint: true });
const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
const tool = basename(process.argv[1]);
let step, output, sql;
if (tool === "helm") {
  assert.equal(args[args.indexOf("-n") + 1], fixture.namespace);
  step = args[0] === "history" ? "history" : args[args.indexOf("--revision") + 1];
  output = step === "history" ? fixture.history : fixture.rows[step];
} else if (args.includes("exec")) {
  step = "withdraw";
  assert.deepEqual(args.slice(-2), ["-f", "-"]);
  const bytes = readFileSync(0);
  sql = bytes.length + ":" + createHash("sha256").update(bytes).digest("hex");
} else {
  step = args[args.indexOf("namespace") + 1];
  const metadata = step === "kube-system" ? { name: step, uid: fixture.clusterUid } :
    { name: step, uid: fixture.install.namespaceUid, labels: {
      "agent-infra.agora.io/environment": "p1", "agent-infra.agora.io/bootstrap-id": fixture.install.installationId,
    } };
  output = { kind: "Namespace", metadata };
}
appendFileSync(fixture.log, JSON.stringify({ step, inode: String(file.ino), digest, mode: Number(file.mode & 0o777n), sql }) + "\\n");
if (output) console.log(JSON.stringify(output));
`;
	for (const file of ["helm", "kubectl"])
		writeFileSync(join(bin, file), cli, { mode: 0o700 });
	const path = process.env.PATH;
	process.env.PATH = `${bin}:${path}`;
	t.after(() => {
		process.env.PATH = path;
	});
	return () =>
		readFileSync(log, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
}

test("formal p1 rollback keeps the original private kubeconfig across approval and native subprocesses", async (t) => {
	for (const archive of [false, true]) {
		for (const change of [
			"unchanged",
			"overwritten",
			"replaced",
			"before approval",
			"approval failure",
		]) {
			await t.test(`${archive ? "archive" : "checkout"} ${change}`, (tt) => {
				const f = fixture(tt);
				const source = prepareRollbackExecutor(
					join(f.root, "executor"),
					archive,
				);
				const observations = observeNativeRollback(tt, f);
				const { kubeconfig } = f.target;
				const original = readFileSync(kubeconfig);
				const identity = {
					inode: String(statSync(kubeconfig, { bigint: true }).ino),
					digest: hash(original),
					mode: 0o600,
				};
				const trace = [];
				const reads = ["kube-system", namespace, "10", "history", "11"];
				const commit = "a".repeat(40);
				let result;
				let failure;
				try {
					result = deployRollback(
						{
							...f.target,
							chart: source.chart,
							productionHosts: [],
							approval: { deploymentCommit: commit, fromRevision: "11" },
						},
						[revision],
						{
							executorEnvironment: source.env,
							confirm: () => true,
							run: (tool, args, options) => {
								const ok = (stdout = "") => ({ status: 0, stdout });
								if (tool === "kubectl") {
									if (args.includes("kube-system")) return ok(clusterUid);
									if (args.includes("ingress")) return ok('{"items":[]}');
									return ok(
										JSON.stringify({
											metadata: {
												uid: install.namespaceUid,
												labels: {
													"agent-infra.agora.io/environment": "p1",
													[bootstrap]: install.installationId,
												},
											},
										}),
									);
								}
								if (tool === "helm") {
									if (args[2] === "history")
										return ok(JSON.stringify(f.state.history));
									if (args[3] === "manifest") return ok("kind: Deployment\n");
									if (args[3] === "values") return ok("{}");
									trace.push(args[2]);
									return ok();
								}
								switch (args[0].split("/").at(-1)) {
									case "preview-slot-writer.ts":
										trace.push(args[1]);
										return ok(args[1] === "changing" ? "42\n" : "");
									case "networkpolicy-gate.mjs":
										return ok();
									case "template-publication-deploy.ts":
										if (change === "before approval")
											writeFileSync(kubeconfig, "synthetic-replacement");
										return ok("[]");
									case "deploy-gate.mjs":
										trace.push("approval");
										assert.equal(options.env.PLANNED_HELM_COMMIT, commit);
										assert.deepEqual(
											observations(),
											reads.map((step) => ({ step, ...identity })),
										);
										if (
											change === "overwritten" ||
											change === "approval failure"
										)
											writeFileSync(kubeconfig, "synthetic-replacement");
										if (change === "replaced")
											renameSync(
												f.save("replacement", original.toString("utf8")),
												kubeconfig,
											);
										return change === "approval failure"
											? { status: 7, stdout: canary }
											: ok();
									default:
										assert.fail("unexpected rollback command");
								}
							},
						},
					);
				} catch (error) {
					failure = error;
				}
				const seen = observations();
				const writes = seen.filter(({ step }) => step === "withdraw");
				const valid = change === "unchanged";
				assert.equal(writes.length, Number(valid));
				if (valid) {
					assert.ifError(failure);
					assert.deepEqual(result, {
						checkOnly: false,
						targetRevision: revision,
						currentRevision: 11,
					});
					assert.deepEqual(trace, [
						"changing",
						"approval",
						"rollback",
						"test",
						"reconcile",
					]);
					assert.deepEqual(
						seen,
						[...reads, ...reads, "kube-system", namespace]
							.map((step) => ({ step, ...identity }))
							.concat([
								{
									step: "withdraw",
									...identity,
									sql: `${sql.length}:${hash(sql)}`,
								},
							]),
					);
				} else {
					assert.equal(
						failure?.message,
						change === "approval failure"
							? "DEPLOY_ROLLBACK_APPROVAL_CHANGED"
							: "DEPLOY_ROLLBACK_PREVIEW_KUBECONFIG_UNVERIFIED",
					);
					assert.equal(failure?.exitCode, 2);
					assert.doesNotMatch(
						String(failure?.stack),
						/SYNTHETIC_PRIVATE_DO_NOT_OUTPUT|synthetic-replacement/u,
					);
					assert.deepEqual(
						seen,
						reads.map((step) => ({ step, ...identity })),
					);
					assert.deepEqual(
						trace,
						change === "before approval"
							? ["changing"]
							: ["changing", "approval"],
					);
				}
			});
		}
	}
});
