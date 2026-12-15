import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { databaseInitialization } from "../deploy/ack/database-initialization.ts";

const inputs = {
	installationId: "11111111-1111-4111-8111-111111111111",
	namespace: "test",
	adminRole: "bootstrap_admin",
	platformUrl:
		"postgres://platform_user:platform-canary-password@agent-infra-postgres/platform_db",
	directoryMigrationUrl:
		"postgres://directory_owner:migration-canary-password@agent-infra-postgres/directory_db",
	directoryUrl:
		"postgres://directory_runtime:runtime-canary-password@agent-infra-postgres/directory_db",
};

test("database SQL contains only SCRAM verifiers and is deterministic for one installation", () => {
	const first = databaseInitialization(inputs);
	assert.deepEqual(databaseInitialization(inputs), first);
	for (const secret of [
		"platform-canary-password",
		"migration-canary-password",
		"runtime-canary-password",
	])
		assert(
			!first.sql.includes(secret) && !first.verificationSql.includes(secret),
		);
	assert.equal((first.sql.match(/CREATE ROLE/g) ?? []).length, 3);
	assert.equal((first.sql.match(/CREATE DATABASE/g) ?? []).length, 2);
	assert(first.sql.includes("SCRAM-SHA-256"));
	assert.throws(() =>
		databaseInitialization({ ...inputs, adminRole: "platform_user" }),
	);
	assert.throws(() =>
		databaseInitialization({ ...inputs, directoryUrl: inputs.platformUrl }),
	);
	assert.throws(() =>
		databaseInitialization({
			...inputs,
			platformUrl: inputs.platformUrl.replace(
				"agent-infra-postgres",
				"foreign.example",
			),
		}),
	);
});

// Explicit opt-in: isolated native PostgreSQL process, never a shared service or ACK.
// biome-ignore lint/suspicious/noUndeclaredEnvVars: Direct node --test fixture outside Turbo.
const pgBin = process.env.ACK_NATIVE_PG_BIN;
test("native PostgreSQL accepts generated SCRAM passwords and enforces database/role separation", {
	skip: !pgBin,
	timeout: 30_000,
}, async () => {
	const directory = await mkdtemp(join(tmpdir(), "ack-pg-native-"));
	const data = join(directory, "data");
	const run = (tool, args, input, env = {}) =>
		spawnSync(join(pgBin, tool), args, {
			encoding: "utf8",
			input,
			env: { ...process.env, ...env },
			timeout: 15_000,
		});
	const listener = createServer();
	listener.listen(0, "127.0.0.1");
	await once(listener, "listening");
	const port = listener.address().port;
	await new Promise((resolve) => listener.close(resolve));
	let started = false;
	try {
		const init = run("initdb", [
			"-D",
			data,
			"-U",
			inputs.adminRole,
			"--auth-local=trust",
			"--auth-host=scram-sha-256",
			"--no-locale",
			"--encoding=UTF8",
		]);
		assert.equal(
			init.status,
			0,
			"isolated initdb failed: " + init.stderr.trim(),
		);
		assert.equal(
			run("pg_ctl", [
				"-D",
				data,
				"-l",
				join(directory, "server.log"),
				"-o",
				`-h 127.0.0.1 -p ${port} -k ${directory}`,
				"-w",
				"start",
			]).status,
			0,
			"isolated postgres start failed",
		);
		started = true;
		const admin = (sql) =>
			run(
				"psql",
				[
					"-X",
					"-h",
					directory,
					"-p",
					String(port),
					"-U",
					inputs.adminRole,
					"-d",
					"postgres",
					"-v",
					"ON_ERROR_STOP=1",
					"-At",
					"-f",
					"-",
				],
				sql,
			);
		const generated = databaseInitialization(inputs);
		assert.equal(admin(generated.sql).status, 0, "bootstrap DDL failed");
		assert.equal(admin(generated.verificationSql).stdout.trim(), "t");
		const asRole = (role, password, database, sql) =>
			run(
				"psql",
				[
					"-X",
					"-h",
					"127.0.0.1",
					"-p",
					String(port),
					"-U",
					role,
					"-d",
					database,
					"-v",
					"ON_ERROR_STOP=1",
					"-At",
					"-f",
					"-",
				],
				sql,
				{ PGPASSWORD: password },
			);
		for (const [role, password, database] of [
			["platform_user", "platform-canary-password", "platform_db"],
			["directory_owner", "migration-canary-password", "directory_db"],
			["directory_runtime", "runtime-canary-password", "directory_db"],
		])
			assert.equal(
				asRole(role, password, database, "SELECT current_user;").stdout.trim(),
				role,
			);
		assert.notEqual(
			asRole(
				"directory_runtime",
				"runtime-canary-password",
				"platform_db",
				"SELECT 1;",
			).status,
			0,
		);
		assert.notEqual(
			asRole(
				"platform_user",
				"platform-canary-password",
				"directory_db",
				"SELECT 1;",
			).status,
			0,
		);
		assert.notEqual(
			asRole(
				"directory_runtime",
				"wrong-canary-password",
				"directory_db",
				"SELECT 1;",
			).status,
			0,
		);
		assert.notEqual(
			asRole(
				"directory_runtime",
				"runtime-canary-password",
				"directory_db",
				"CREATE TABLE unauthorized(id int);",
			).status,
			0,
		);
		assert.equal(
			asRole(
				"directory_owner",
				"migration-canary-password",
				"directory_db",
				"CREATE SCHEMA enterprise_directory; CREATE TABLE enterprise_directory.test(id int); GRANT USAGE ON SCHEMA enterprise_directory TO directory_runtime; GRANT SELECT,INSERT ON enterprise_directory.test TO directory_runtime;",
			).status,
			0,
		);
		assert.equal(
			asRole(
				"directory_runtime",
				"runtime-canary-password",
				"directory_db",
				"INSERT INTO enterprise_directory.test VALUES(1); SELECT count(*) FROM enterprise_directory.test;",
			).status,
			0,
		);
		assert.equal(admin(generated.verificationSql).stdout.trim(), "t");
	} finally {
		let stopped = !started;
		if (started)
			stopped =
				run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]).status === 0;
		if (stopped) await rm(directory, { recursive: true });
		assert(stopped, "isolated postgres cleanup failed");
	}
});

// Use the same opt-in native PostgreSQL harness as the initialization regression.
test("native PostgreSQL fences single Agent registration for legacy and isolated installation bindings", {
	skip: !pgBin,
	timeout: 30_000,
}, async () => {
	const { readFile } = await import("node:fs/promises");
	const sqlFile = new URL(
		"../deploy/ack/operator/single-agent-release.sql",
		import.meta.url,
	);
	const script = await readFile(sqlFile, "utf8");
	const directory = await mkdtemp(join(tmpdir(), "ack-release-pg-"));
	const data = join(directory, "data");
	const run = (tool, args, input) =>
		spawnSync(join(pgBin, tool), args, {
			encoding: "utf8",
			input,
			timeout: 15_000,
		});
	const root = "release_fixture_root";
	const runSql = (actor, database, sql, variables = {}) =>
		run(
			"psql",
			[
				"-XwqAt",
				"-h",
				directory,
				"-U",
				actor,
				"-d",
				database,
				"-v",
				"ON_ERROR_STOP=1",
				...Object.entries(variables).flatMap(([key, value]) => [
					"-v",
					`${key}=${value}`,
				]),
				"-f",
				"-",
			],
			sql,
		);
	const checked = (result) => {
		assert.equal(result.status, 0, result.stderr);
		return result.stdout.trim();
	};
	let started = false;
	try {
		checked(
			run("initdb", [
				"-D",
				data,
				"-U",
				root,
				"--auth-local=trust",
				"--no-locale",
				"--encoding=UTF8",
			]),
		);
		checked(
			run("pg_ctl", [
				"-D",
				data,
				"-l",
				join(directory, "server.log"),
				"-o",
				`-h '' -k ${directory}`,
				"-w",
				"start",
			]),
		);
		started = true;
		for (const [database, app, admin] of [
			["agent_infra_platform", "agent_infra_platform", "agent_infra_admin"],
			["preview_p2_db", "preview_p2_application", "preview_p2_admin"],
		]) {
			checked(
				runSql(
					root,
					"postgres",
					`CREATE ROLE ${app} LOGIN; CREATE ROLE ${admin} LOGIN SUPERUSER;
				CREATE DATABASE ${database} OWNER ${app};`,
				),
			);
			const registration = (revision, digit) => ({
				sourceSha: digit.repeat(40),
				binding: {
					schemaVersion: 1,
					revision,
					operatorIds: ["fixture-operator"],
					target: {
						schemaVersion: 1,
						releaseId: "old-to-new",
						agentId: "agent-x",
						templateId: "claude",
						expectedConfigurationRevision: 1,
						expectedImageDigest: "sha256:" + "a".repeat(64),
						targetImageDigest: "sha256:" + digit.repeat(64),
					},
				},
			});
			const first = registration("version-1", "b");
			const next = registration("version-2", "c");
			const original = {
				sourceSha: first.sourceSha,
				target: first.binding.target,
			};
			const invoke = (record, options = {}) =>
				runSql(options.actor ?? admin, options.database ?? database, script, {
					database_name: database,
					application_role: app,
					administrator_role: admin,
					release_record: JSON.stringify(record),
					expected_registration: JSON.stringify(options.expected ?? null),
					read_only: options.verify ? "on" : "off",
					...(options.next
						? { next_release_record: JSON.stringify(options.next) }
						: {}),
					...options.variables,
				});
			const table = "deployment_ops.single_agent_template_release";
			const snapshot = () =>
				checked(
					runSql(
						app,
						database,
						`SELECT source_sha || ':' || xmin::text FROM ${table};`,
					),
				);
			const denied = (result, code) => {
				assert.notEqual(result.status, 0);
				assert.ok(result.stderr.includes(code), result.stderr);
			};
			denied(
				invoke(first, { database: "postgres" }),
				"SINGLE_AGENT_RELEASE_WRITER_INVALID",
			);
			denied(
				invoke(first, { actor: app }),
				"SINGLE_AGENT_RELEASE_WRITER_INVALID",
			);
			denied(
				invoke(first, { variables: { application_role: "invalid;role" } }),
				"SINGLE_AGENT_RELEASE_WRITER_INVALID",
			);
			checked(
				runSql(
					root,
					database,
					`CREATE SCHEMA deployment_ops AUTHORIZATION ${app};`,
				),
			);
			denied(invoke(first), "SINGLE_AGENT_RELEASE_SCHEMA_OWNER_INVALID");
			checked(runSql(root, database, "DROP SCHEMA deployment_ops;"));
			checked(invoke(first));
			const before = snapshot();
			assert.ok(before.startsWith(first.sourceSha + ":"));
			checked(invoke(first));
			checked(invoke(first, { verify: true }));
			assert.equal(snapshot(), before);
			denied(
				runSql(app, database, `DELETE FROM ${table};`),
				"permission denied",
			);
			denied(runSql(app, database, `SET ROLE ${admin};`), "permission denied");
			checked(runSql(root, database, `GRANT INSERT ON ${table} TO ${app};`));
			denied(
				invoke(null, { expected: original }),
				"SINGLE_AGENT_RELEASE_API_ACL_INVALID",
			);
			checked(runSql(root, database, `REVOKE INSERT ON ${table} FROM ${app};`));
			checked(runSql(root, database, `ALTER TABLE ${table} OWNER TO ${app};`));
			denied(invoke(first), "SINGLE_AGENT_RELEASE_TABLE_OWNER_INVALID");
			checked(
				runSql(
					root,
					database,
					`ALTER TABLE ${table} OWNER TO ${admin}; GRANT SELECT ON ${table} TO ${app};`,
				),
			);
			denied(invoke(next), "SINGLE_AGENT_RELEASE_BASELINE_INVALID");
			denied(
				invoke(null, { expected: { ...original, sourceSha: next.sourceSha } }),
				"SINGLE_AGENT_RELEASE_BASELINE_INVALID",
			);
			denied(
				invoke(null, {
					expected: original,
					next: registration("version-1", "d"),
				}),
				"SINGLE_AGENT_RELEASE_REVISION_REUSED",
			);
			assert.equal(snapshot(), before);
			checked(invoke(null, { expected: original, next }));
			checked(invoke(null, { expected: original, next, verify: true }));
			assert.equal(snapshot(), "");
			checked(invoke(next));
			assert.ok(snapshot().startsWith(next.sourceSha + ":"));
			checked(
				invoke(null, {
					expected: { sourceSha: next.sourceSha, target: next.binding.target },
				}),
			);
			assert.equal(snapshot(), "");
		}
	} finally {
		if (started) run("pg_ctl", ["-D", data, "-w", "stop"]);
		await rm(directory, { recursive: true, force: true });
	}
});
