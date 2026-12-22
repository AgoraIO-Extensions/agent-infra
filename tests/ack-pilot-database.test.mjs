import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { backupPilotMigrations } from "../deploy/ack/pilot-database.ts";

function source(t) {
	const dir = mkdtempSync(join(tmpdir(), "pilot-pg-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	for (const store of ["platform", "enterprise-directory"]) {
		const meta = join(dir, "migrations", store, "meta");
		mkdirSync(meta, { recursive: true });
		writeFileSync(
			join(meta, "_journal.json"),
			JSON.stringify({ entries: [{ when: 11 }, { when: 22 }, { when: 33 }] }),
		);
	}
	return dir;
}

test("migration check finds gaps below the latest revision in both databases and never treats unreadable history as current", (t) => {
	const app = source(t);
	const backups = [];
	const pg = (args) => {
		const [db, operation] = args.slice(-2);
		if (operation.endsWith(".dump")) backups.push(db);
		return db === "agent_infra_platform" ? "[11,33]" : "[11,22,33]";
	};
	backupPilotMigrations(app, "123-2", pg);
	assert.deepEqual(backups, ["agent_infra_platform"]);
	assert.throws(() => backupPilotMigrations(app, "123-2", () => "bad data"));
	assert.throws(
		() =>
			backupPilotMigrations(app, "123-2", () => {
				throw Error("unavailable");
			}),
		/unavailable/,
	);
	assert.throws(() => backupPilotMigrations(app, "../../bad", pg));
});

test("pre-migration dumps survive a real PostgreSQL restore and no-op migrations do not dump again", (t) => {
	const tools = [
		"initdb",
		"pg_ctl",
		"createdb",
		"psql",
		"pg_dump",
		"pg_restore",
	];
	if (
		process.getuid?.() === 0 ||
		tools.some((tool) => spawnSync(tool, ["--version"]).status !== 0)
	) {
		t.skip("requires local PostgreSQL binaries and a non-root user");
		return;
	}
	const app = source(t);
	const data = join(app, "pgdata");
	const env = {
		PATH: process.env.PATH,
		LC_ALL: "C",
		PGHOST: app,
		PGUSER: "pilot",
		POSTGRES_USER: "pilot",
		POSTGRES_PASSWORD: "",
		PGDATA: data,
	};
	const run = (cmd, args) =>
		execFileSync(cmd, args, {
			env,
			stdio: ["ignore", "pipe", "pipe"],
			encoding: "utf8",
		});
	run("initdb", ["-D", data, "-U", "pilot", "--no-locale", "--auth=trust"]);
	run("pg_ctl", [
		"-D",
		data,
		"-o",
		`-k ${app} -c listen_addresses=''`,
		"-l",
		join(app, "log"),
		"-w",
		"start",
	]);
	try {
		const sql = (db, query) =>
			run("psql", [
				"-XqAt",
				"-v",
				"ON_ERROR_STOP=1",
				"-d",
				db,
				"-c",
				query,
			]).trim();
		const pg = (args) => run("sh", args.slice(args.indexOf("--") + 2));
		const databases = ["agent_infra_platform", "agent_infra_directory"];
		for (const db of databases) {
			run("createdb", [db]);
			sql(
				db,
				"CREATE TABLE sentinel(id int); INSERT INTO sentinel VALUES (42)",
			);
		}
		backupPilotMigrations(app, "123-1", pg);
		for (const db of databases) {
			const dump = join(data, "pilot-backups", `${db}-123-1.dump`);
			assert.ok(readFileSync(dump).length > 0);
			run("createdb", [`${db}_copy`]);
			run("pg_restore", ["--exit-on-error", "-d", `${db}_copy`, dump]);
			assert.equal(sql(`${db}_copy`, "SELECT id FROM sentinel"), "42");
			const schema = db.endsWith("platform")
				? "platform_migrations"
				: "enterprise_directory_migrations";
			sql(
				db,
				`CREATE SCHEMA ${schema}; CREATE TABLE ${schema}.history(created_at bigint); INSERT INTO ${schema}.history VALUES(11),(22),(33)`,
			);
		}
		backupPilotMigrations(app, "123-2", pg);
		for (const db of databases)
			assert.throws(
				() => readFileSync(join(data, "pilot-backups", `${db}-123-2.dump`)),
				{ code: "ENOENT" },
			);
	} finally {
		run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
	}
});
